import { stripMarkdown } from '../utils/markdown.js';
import React, { useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import TextField from '@mui/material/TextField';
import Switch from '@mui/material/Switch';
import FormControlLabel from '@mui/material/FormControlLabel';
import Collapse from '@mui/material/Collapse';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import InputAdornment from '@mui/material/InputAdornment';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import PlaylistAddRoundedIcon from '@mui/icons-material/PlaylistAddRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import ReplayRoundedIcon from '@mui/icons-material/ReplayRounded';
import GavelRoundedIcon from '@mui/icons-material/GavelRounded';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import EditRoundedIcon from '@mui/icons-material/EditRounded';
import VisibilityRoundedIcon from '@mui/icons-material/VisibilityRounded';
import SubdirectoryArrowLeftRoundedIcon from '@mui/icons-material/SubdirectoryArrowLeftRounded';
import PlaylistAddCheckRoundedIcon from '@mui/icons-material/PlaylistAddCheckRounded';
import StopRoundedIcon from '@mui/icons-material/StopRounded';
import SmartToyRoundedIcon from '@mui/icons-material/SmartToyRounded';
import Alert from '@mui/material/Alert';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { useTaskBoardStore, type BoardTask, type TaskStatus } from '../hooks/useTaskBoardStore.js';
import { useNow } from '../hooks/useNow.js';
import { TaskEditorDialog, type TaskDraft } from '../components/TaskEditorDialog.js';
import { PipelineStepper } from '../components/PipelineStepper.js';
import { StatusIcon, fmtMs } from '../components/StatusBits.js';
import { StopRunButton } from '../components/StopRunButton.js';
import { AutopilotBar } from '../components/AutopilotBar.js';
import { GoalsPanel } from '../components/GoalsPanel.js';
import { GroomingPanel } from '../components/GroomingPanel.js';
import { TrustPanel } from '../components/TrustPanel.js';
import { QuickSuggestions } from '../components/QuickSuggestions.js';
import { prettyName } from '../data/pipelineMap.js';
import { resolveActiveAgent, type ActiveAgentInfo } from '../data/activeAgent.js';
import { ProfileBridge } from '../services/profileApi.js';
import { useBriefStore } from '../hooks/useBriefStore.js';
import { BRIEF_DISCLAIMER, chipFor } from '../data/briefs.js';

interface ColumnDef {
  status: TaskStatus;
  label: string;
  hint: string;
  color: string;
}

const COLUMNS: ColumnDef[] = [
  { status: 'backlog', label: 'Backlog', hint: 'Ideas nobody has taken yet. Drag to To Do to hand one to the team, or press Run.', color: '#94a3b8' },
  { status: 'todo', label: 'To Do', hint: 'Assigned and ready. Press Run, drag it to In Progress, or let Autopilot start it.', color: '#38bdf8' },
  { status: 'running', label: 'In Progress', hint: 'The studio team is working on it.', color: '#818cf8' },
  { status: 'awaiting_approval', label: 'Needs Your Approval', hint: 'Paused at the approval gate.', color: '#f59e0b' },
  { status: 'blocked_by_env', label: 'Blocked (Env)', hint: 'Waiting on a local database, service, or CLI dependency.', color: '#fb923c' },
  { status: 'done', label: 'Done', hint: 'Finished and verified.', color: '#10b981' },
  { status: 'failed', label: 'Failed / Rejected', hint: 'Drag to Backlog to retry.', color: '#f43f5e' },
];

const relTime = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

const LIVE_PULSE_SX = {
  width: 8,
  height: 8,
  borderRadius: '50%',
  backgroundColor: '#818cf8',
  boxShadow: '0 0 0 0 rgba(129, 140, 248, 0.7)',
  flexShrink: 0,
  animation: 'agentPulse 1.6s ease-out infinite',
  '@keyframes agentPulse': {
    '0%': { boxShadow: '0 0 0 0 rgba(129, 140, 248, 0.7)' },
    '70%': { boxShadow: '0 0 0 6px rgba(129, 140, 248, 0)' },
    '100%': { boxShadow: '0 0 0 0 rgba(129, 140, 248, 0)' },
  },
} as const;

const formatActiveAgentNames = (agent: ActiveAgentInfo | null): string =>
  agent ? agent.names.join(', ') : '';

/** Live stage/progress of the shared ADK pipeline, shown on the running card and the status strip. */
const useLiveProgress = (task?: BoardTask | null) => {
  const dagNodes = useAgentPipelineStore((s) => s.dagNodes);
  const agentRuns = useAgentPipelineStore((s) => s.agentRuns);
  const catalog = useAgentPipelineStore((s) => s.catalog);
  const logs = useAgentPipelineStore((s) => s.logs);
  const finished = dagNodes.filter((n) => n.status === 'completed').length;
  const current = dagNodes.find((n) => n.status === 'running') ?? dagNodes.find((n) => n.status === 'idle');
  const working = Object.values(agentRuns).filter((r) => r.status === 'running');
  const lastTool = working.flatMap((r) => r.toolCalls).sort((a, b) => b.at - a.at)[0];
  const activeAgent = resolveActiveAgent({ dagNodes, agentRuns, catalog, logs, task });
  return {
    finished,
    total: dagNodes.length,
    current,
    currentName: current?.name ?? 'Finishing up',
    step: Math.min(finished + 1, dagNodes.length),
    workers: working.map((r) => prettyName(r.name)),
    activeAgent,
    lastTool,
  };
};

/** Who a task is for, in the words the board uses. */
const assigneeLabel = (task: BoardTask): string | null =>
  task.assignee === null ? null : task.assignee.kind === 'team' ? 'Studio team' : prettyName(task.assignee.agentId);

const ORIGIN_LABEL: Partial<Record<BoardTask['origin'], string>> = {
  agent: 'Made by an agent',
  'artifact-derivation': 'Derived from a run',
  goal: 'Planned for a goal',
};

const TaskCard: React.FC<{
  task: BoardTask;
  busy: boolean;
  onEdit: (t: BoardTask) => void;
}> = ({ task, busy, onEdit }) => {
  const runTask = useTaskBoardStore((s) => s.runTask);
  const removeTask = useTaskBoardStore((s) => s.removeTask);
  const requeueTask = useTaskBoardStore((s) => s.requeueTask);
  const moveTask = useTaskBoardStore((s) => s.moveTask);
  const openTask = useTaskBoardStore((s) => s.openTask);
  const reviewTask = useTaskBoardStore((s) => s.reviewTask);
  // On the personal assistant's board every profile's tasks are together, so each card says whose it is
  const showProfile = useTaskBoardStore((s) => s.scope === 'all');
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  const isRunning = task.status === 'running';
  const progress = useLiveProgress(isRunning ? task : null);
  const now = useNow(isRunning);
  const elapsedMs = isRunning
    ? Math.max(0, now - (progress.activeAgent?.startedAt ?? (task.startedAt ? new Date(task.startedAt).getTime() : now)))
    : 0;
  const activeAgentLabel = formatActiveAgentNames(progress.activeAgent) || progress.currentName;
  // Prepared while the system was quiet; only for ideas still waiting (the store keeps no others)
  const brief = useBriefStore((s) => s.byTask[task.id]);
  const briefChip = brief ? chipFor(brief) : null;

  const open = () => openTask(task.id);

  return (
    <Paper
      draggable
      role='button'
      tabIndex={0}
      aria-label={`Open details for ${task.title}`}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          open();
        }
      }}
      onDragStart={(e) => e.dataTransfer.setData('text/task-id', task.id)}
      elevation={0}
      sx={{
        p: 1.75,
        borderRadius: '12px',
        cursor: 'pointer',
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        borderColor: isRunning ? 'rgba(129,140,248,0.45)' : undefined,
        '&:hover': { borderColor: 'rgba(129,140,248,0.6)' },
      }}
    >
      {isRunning && (
        <Box
          data-testid='card-active-agent'
          role='button'
          tabIndex={0}
          onClick={(e) => {
            e.stopPropagation();
            if (progress.current) openInspector({ kind: 'step', id: progress.current.id });
          }}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && progress.current) {
              e.preventDefault();
              e.stopPropagation();
              openInspector({ kind: 'step', id: progress.current.id });
            }
          }}
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            px: 1,
            py: 0.6,
            borderRadius: '8px',
            backgroundColor: 'rgba(129,140,248,0.16)',
            border: '1px solid rgba(129,140,248,0.38)',
            cursor: 'pointer',
            '&:hover': { backgroundColor: 'rgba(129,140,248,0.24)' },
          }}
        >
          <Box sx={LIVE_PULSE_SX} />
          <Typography variant='caption' sx={{ fontWeight: 800, color: '#c7d2fe', letterSpacing: '0.03em', flexShrink: 0 }}>
            RUNNING
          </Typography>
          <Typography variant='caption' sx={{ color: 'rgba(199,210,254,0.65)', flexShrink: 0 }}>
            &middot;
          </Typography>
          <SmartToyRoundedIcon sx={{ fontSize: 14, color: '#a5b4fc', flexShrink: 0 }} />
          <Typography variant='caption' sx={{ fontWeight: 700, color: '#f8fafc', minWidth: 0, flexGrow: 1 }} noWrap>
            {activeAgentLabel}
          </Typography>
          <Typography variant='caption' sx={{ fontFamily: 'monospace', color: '#a5b4fc', fontSize: '0.68rem', flexShrink: 0 }}>
            {fmtMs(elapsedMs)}
          </Typography>
        </Box>
      )}

      <Typography variant='subtitle2' sx={{ fontWeight: 700, lineHeight: 1.3 }}>
        {task.title}
      </Typography>

      {task.description !== task.title && (
        <Typography variant='caption' color='text.secondary' sx={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          {task.description}
        </Typography>
      )}

      {isRunning && (
        <Box onClick={(e) => e.stopPropagation()}>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.5 }}>
            <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 600 }} noWrap>
              {progress.currentName}
            </Typography>
            <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace', flexShrink: 0 }}>
              {progress.total > 0 ? `${progress.step}/${progress.total}` : 'Starting'}
            </Typography>
          </Box>
          <PipelineStepper />
          {progress.lastTool && (
            <Typography variant='caption' color='text.disabled' sx={{ display: 'block', mt: 0.5, fontFamily: 'monospace' }} noWrap>
              {progress.lastTool.tool}({progress.lastTool.args})
            </Typography>
          )}
        </Box>
      )}

      {task.note && !isRunning && (
        <Typography
          variant='caption'
          sx={{ color: task.status === 'failed' ? 'error.light' : 'text.secondary', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
        >
          {stripMarkdown(task.note)}
        </Typography>
      )}

      {/* Static metadata demoted to a muted footer row so it does not compete with live execution state */}
      <Box
        data-testid='card-metadata-footer'
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          flexWrap: 'wrap',
          pt: 0.75,
          borderTop: '1px solid rgba(255, 255, 255, 0.06)',
          opacity: isRunning ? 0.72 : 0.9,
        }}
      >
        {brief && briefChip && (
          <Tooltip title={`${brief.summary} ${BRIEF_DISCLAIMER}`}>
            <Chip
              data-testid='brief-chip'
              label={briefChip.label}
              size='small'
              color={briefChip.color}
              variant={briefChip.outlined ? 'outlined' : 'filled'}
              sx={{ height: 20, fontSize: '0.68rem' }}
            />
          </Tooltip>
        )}
        {showProfile && <Chip label={task.app} size='small' variant='outlined' sx={{ height: 20, fontSize: '0.66rem', fontWeight: 600, color: 'text.secondary', borderColor: 'rgba(148,163,184,0.28)' }} />}
        {assigneeLabel(task) && <Chip label={assigneeLabel(task)} size='small' variant='outlined' sx={{ height: 20, fontSize: '0.66rem', color: 'text.secondary', borderColor: 'rgba(148,163,184,0.28)' }} />}
        {task.highImpact && <Chip label={task.approvalLabel || (task.approverRole ? `${task.approverRole} gate` : 'Approval gate')} size='small' color='warning' variant='outlined' sx={{ height: 20, fontSize: '0.66rem' }} />}
        {task.autonomous && !task.highImpact && <Chip label='Autonomous' size='small' color='success' variant='outlined' sx={{ height: 20, fontSize: '0.66rem' }} />}
        {ORIGIN_LABEL[task.origin] && <Chip label={ORIGIN_LABEL[task.origin]} size='small' variant='outlined' sx={{ height: 20, fontSize: '0.66rem', color: 'text.secondary', borderColor: 'rgba(148,163,184,0.22)' }} />}
        {task.parentTaskId && (
          <Chip
            icon={<SubdirectoryArrowLeftRoundedIcon sx={{ fontSize: '0.9rem !important' }} />}
            label={task.parentTaskId}
            size='small'
            onClick={(e) => {
              e.stopPropagation();
              openTask(task.parentTaskId);
            }}
            sx={{ height: 20, fontSize: '0.66rem', fontFamily: 'monospace' }}
          />
        )}
        <Chip label={task.targetDirectory} size='small' sx={{ height: 20, fontSize: '0.66rem', fontFamily: 'monospace', color: 'text.secondary', backgroundColor: 'rgba(148,163,184,0.1)' }} />
        <Typography variant='caption' color='text.disabled' sx={{ ml: 'auto', fontSize: '0.68rem' }}>
          {relTime(task.updatedAt)}
        </Typography>
      </Box>

      <Box onClick={(e) => e.stopPropagation()} sx={{ display: 'flex', gap: 0.5, justifyContent: 'flex-end', alignItems: 'center' }}>
        {task.status === 'running' && (
          <>
            <StopRunButton taskId={task.id} title={task.title} />
            <Button size='small' startIcon={<VisibilityRoundedIcon />} onClick={open} sx={{ py: 0.25 }}>
              Watch live
            </Button>
          </>
        )}
        {task.status === 'backlog' && (
          <Tooltip title='Move to To Do, assigned to the studio team'>
            <IconButton size='small' aria-label='Move to To Do' onClick={() => void moveTask(task.id, 'todo')}>
              <PlaylistAddCheckRoundedIcon fontSize='small' />
            </IconButton>
          </Tooltip>
        )}
        {(task.status === 'backlog' || task.status === 'todo') && (
          <Tooltip title={busy ? 'Another task is running. Tasks run one at a time.' : ''}>
            <span>
              <Button size='small' variant='contained' startIcon={<PlayArrowRoundedIcon />} disabled={busy} onClick={() => void runTask(task.id)} sx={{ py: 0.25, px: 1.5 }}>
                Run
              </Button>
            </span>
          </Tooltip>
        )}
        {task.status === 'todo' && (
          <Button size='small' color='inherit' onClick={() => void moveTask(task.id, 'backlog')} sx={{ py: 0.25 }}>
            To Backlog
          </Button>
        )}
        {task.status === 'awaiting_approval' && (
          <Button size='small' variant='contained' color='warning' startIcon={<GavelRoundedIcon />} disabled={busy} onClick={() => reviewTask(task.id)} sx={{ py: 0.25, px: 1.5 }}>
            Review
          </Button>
        )}
        {task.status === 'blocked_by_env' && (
          <Button size='small' variant='outlined' color='warning' startIcon={<PlayArrowRoundedIcon />} disabled={busy} onClick={() => void runTask(task.id)} sx={{ py: 0.25 }}>
            Retry
          </Button>
        )}
        {(task.status === 'failed' || task.status === 'done') && (
          <Button size='small' startIcon={<ReplayRoundedIcon />} onClick={() => void requeueTask(task.id)} sx={{ py: 0.25 }}>
            Requeue
          </Button>
        )}
        {task.status !== 'running' && (
          <>
            <Tooltip title='Edit task'>
              <IconButton size='small' aria-label='Edit task' onClick={() => onEdit(task)}>
                <EditRoundedIcon fontSize='small' />
              </IconButton>
            </Tooltip>
            <Tooltip title='Delete task'>
              <IconButton size='small' aria-label='Delete task' onClick={() => void removeTask(task.id)}>
                <DeleteOutlineRoundedIcon fontSize='small' />
              </IconButton>
            </Tooltip>
          </>
        )}
      </Box>
    </Paper>
  );
};

/**
 * Work the personal assistant handed to another profile. It runs there, not on the board, so the card only reports it: who has it, how
 * it stands, and what came back. You can stop it, or (when it waits for an approval) open the profile that holds the decision.
 */
const DelegationCard: React.FC<{ task: BoardTask }> = ({ task }) => {
  const cancelDelegation = useTaskBoardStore((s) => s.cancelDelegation);
  const external = task.external!;
  const inFlight = external.state === 'queued' || external.state === 'running' || external.state === 'waiting';
  return (
    <Paper elevation={0} data-testid='delegation-card' sx={{ p: 1.75, borderRadius: '12px', display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Typography variant='subtitle2' sx={{ fontWeight: 700, lineHeight: 1.3 }}>
        {task.title}
      </Typography>
      {task.note && (
        <Typography
          variant='caption'
          sx={{ color: task.status === 'failed' ? 'error.light' : 'text.secondary', display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
        >
          {stripMarkdown(task.note)}
        </Typography>
      )}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
        <Chip label={task.app} size='small' color='secondary' variant='outlined' sx={{ height: 20, fontSize: '0.68rem', fontWeight: 700 }} />
        <Chip label='Delegated by Seraph' size='small' color='info' variant='outlined' sx={{ height: 20, fontSize: '0.68rem' }} />
        {task.assignee?.kind === 'agent' && <Chip label={prettyName(task.assignee.agentId)} size='small' variant='outlined' sx={{ height: 20, fontSize: '0.68rem' }} />}
        <Typography variant='caption' color='text.disabled' sx={{ ml: 'auto' }}>
          {relTime(task.updatedAt)}
        </Typography>
      </Box>
      {inFlight && (
        <Box sx={{ display: 'flex', gap: 0.5, justifyContent: 'flex-end' }}>
          {external.state === 'waiting' && (
            <Button size='small' variant='outlined' color='warning' onClick={() => void ProfileBridge.select(external.profile)} sx={{ py: 0.25 }}>
              Open {external.profile}
            </Button>
          )}
          <Button size='small' color='inherit' startIcon={<StopRoundedIcon />} onClick={() => void cancelDelegation(external.taskId)} sx={{ py: 0.25 }}>
            Cancel
          </Button>
        </Box>
      )}
    </Paper>
  );
};

/**
 * Shown only while the server cannot make suggestions for the workspace (it keeps no workspaces, or is not reachable). They name no
 * folder and no project: the real Quick Prompts are made for the connected workspace (see QuickSuggestions).
 */
const FALLBACK_PROMPTS = [
  { title: 'Add tests for the riskiest code', description: 'Find the modules whose failure would hurt most, add tests for their behaviour and error paths, and run them.', targetDirectory: '.', isHighImpact: false },
  { title: 'Security pass', description: 'Audit the code for unvalidated input, secrets in code or logs, and unsafe file or shell access. Fix what is clear-cut and list the rest.', targetDirectory: '.', isHighImpact: true },
  { title: 'Write or refresh the README', description: 'Write a README: what this project is, how to install, run and test it, and how the code is laid out.', targetDirectory: '.', isHighImpact: false },
];

export const BoardScreen: React.FC = () => {
  const tasks = useTaskBoardStore((s) => s.tasks);
  const delegated = useTaskBoardStore((s) => s.delegated);
  const elsewhere = useTaskBoardStore((s) => s.elsewhere);
  const scope = useTaskBoardStore((s) => s.scope);
  const placement = useTaskBoardStore((s) => s.placement);
  const choosePlacement = useTaskBoardStore((s) => s.choosePlacement);
  const dismissPlacement = useTaskBoardStore((s) => s.dismissPlacement);
  const boardError = useTaskBoardStore((s) => s.error);
  const clearBoardError = useTaskBoardStore((s) => s.clearError);
  const addTask = useTaskBoardStore((s) => s.addTask);
  const runTask = useTaskBoardStore((s) => s.runTask);
  const requeueTask = useTaskBoardStore((s) => s.requeueTask);
  const moveTask = useTaskBoardStore((s) => s.moveTask);
  const openTask = useTaskBoardStore((s) => s.openTask);
  const logs = useAgentPipelineStore((s) => s.logs);
  const connectedProjectName = useAgentPipelineStore((s) => s.connectedProjectName);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  const maxConcurrent = useTaskBoardStore((s) => s.settings?.maxConcurrentTasks ?? 1);
  const runningTasks = tasks.filter((t) => t.status === 'running');
  const running = runningTasks[0];
  const busy = runningTasks.length >= maxConcurrent;
  const progress = useLiveProgress(running ?? null);
  const now = useNow(Boolean(running));
  const bannerElapsedMs = running
    ? Math.max(0, now - (progress.activeAgent?.startedAt ?? (running.startedAt ? new Date(running.startedAt).getTime() : now)))
    : 0;
  const bannerAgentName = formatActiveAgentNames(progress.activeAgent) || progress.currentName;

  const railRef = useRef<HTMLDivElement | null>(null);
  const columnRefs = useRef<Partial<Record<TaskStatus, HTMLDivElement | null>>>({});

  const jumpToColumn = (status: TaskStatus) => {
    const rail = railRef.current;
    const colEl = columnRefs.current[status];
    if (!rail || !colEl) return;
    rail.scrollTo({ left: Math.max(0, colEl.offsetLeft - rail.offsetLeft), behavior: 'smooth' });
  };

  const [prompt, setPrompt] = useState('');
  const [showOptions, setShowOptions] = useState(false);
  const [highImpact, setHighImpact] = useState(false);
  const [targetDirectory, setTargetDirectory] = useState('src');
  const [statusFilter, setStatusFilter] = useState<'all' | TaskStatus>('all');
  const [profileFilter, setProfileFilter] = useState<string>('all');
  const [dragOver, setDragOver] = useState<TaskStatus | null>(null);
  const [creating, setCreating] = useState<TaskDraft | null>(null);
  const [editing, setEditing] = useState<BoardTask | null>(null);
  const [quickTitle, setQuickTitle] = useState('');

  // Briefs the local models wrote while the system was quiet appear on their own, so look now and then (reading does not count as activity)
  const refreshBriefs = useBriefStore((s) => s.refresh);
  useEffect(() => {
    void refreshBriefs();
    const timer = setInterval(() => {
      if (!document.hidden) void refreshBriefs();
    }, 30_000);
    return () => clearInterval(timer);
  }, [refreshBriefs]);

  // The profiles on a board that spans them, and the tasks left after the profile filter (a profile that has gone is not filtered on)
  // The board's own tasks and the work delegated to other profiles, together; only the board's own count as running or busy above
  const everything = [...delegated, ...tasks];
  const profiles = scope === 'all' ? [...new Set(everything.map((t) => t.app))].sort() : [];
  const activeProfile = profiles.includes(profileFilter) ? profileFilter : 'all';
  const shown = activeProfile === 'all' ? everything : everything.filter((t) => t.app === activeProfile);
  const canSubmit = prompt.trim().length > 0;

  const submit = async (runNow: boolean) => {
    if (!canSubmit) return;
    const text = prompt;
    setPrompt('');
    const id = await addTask({ prompt: text, highImpact, targetDirectory: targetDirectory.trim() || 'src' });
    if (id && runNow && !busy) await runTask(id);
  };

  const quickAdd = () => {
    if (!quickTitle.trim()) return;
    void addTask({ prompt: quickTitle });
    setQuickTitle('');
  };

  const onDrop = (e: React.DragEvent, target: TaskStatus) => {
    e.preventDefault();
    setDragOver(null);
    const task = tasks.find((t) => t.id === e.dataTransfer.getData('text/task-id'));
    if (!task || task.status === target) return;
    const waiting = task.status === 'backlog' || task.status === 'todo';
    const finished = task.status === 'failed' || task.status === 'done';
    // The meaningful moves: start a task that is waiting (or failed), hand a backlog or finished task to the team, or put one back in the backlog.
    if (target === 'running' && (waiting || task.status === 'failed') && !busy) void runTask(task.id);
    else if (target === 'todo' && (task.status === 'backlog' || finished)) void moveTask(task.id, 'todo');
    else if (target === 'backlog' && task.status === 'todo') void moveTask(task.id, 'backlog');
    else if (target === 'backlog' && finished) void requeueTask(task.id);
  };

  const hasEnvBlocked = shown.some((t) => t.status === 'blocked_by_env');
  const visibleColumns = COLUMNS.filter((c) => c.status !== 'blocked_by_env' || hasEnvBlocked || statusFilter === 'blocked_by_env');
  const recentLogs = logs.slice(0, 5);

  return (
    <Box sx={{ py: { xs: 1, md: 2 }, display: 'flex', flexDirection: 'column', gap: 3 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 2, flexWrap: 'wrap' }}>
        <Box>
          <Typography variant='h4' component='h1' sx={{ fontSize: { xs: '1.6rem', md: '2.1rem' } }}>
            Task Board
          </Typography>
          <Typography color='text.secondary'>
            Tell the studio team what to build, then watch each task move across the board. Working on <b>{connectedProjectName}</b>.
          </Typography>
        </Box>
        <Button variant='contained' startIcon={<AddRoundedIcon />} onClick={() => setCreating({})}>
          New task
        </Button>
      </Box>

      <AutopilotBar />

      <TrustPanel />

      <GoalsPanel />

      <GroomingPanel />

      {boardError && (
        <Alert severity='error' onClose={clearBoardError}>
          {boardError}
        </Alert>
      )}

      {/* The personal assistant could not tell which profile a new task is for: it asks, and nothing is created until you choose */}
      {placement && (
        <Alert
          severity='warning'
          onClose={dismissPlacement}
          action={placement.candidates.map((profile) => (
            <Button key={profile} size='small' color='inherit' onClick={() => void choosePlacement(profile)}>
              {profile}
            </Button>
          ))}
        >
          {placement.question}
        </Alert>
      )}

      {/* A board is one profile's: an empty one says where the work is, so it is not mistaken for an empty system */}
      {tasks.length === 0 && Object.keys(elsewhere).length > 0 && (
        <Alert
          severity='info'
          action={Object.entries(elsewhere).map(([profile, count]) => (
            <Button key={profile} size='small' color='inherit' onClick={() => void ProfileBridge.select(profile)}>
              Open {profile} ({count})
            </Button>
          ))}
        >
          This profile has no tasks. Other profiles do.
        </Alert>
      )}

      {/* Prompt bar: the fastest way to talk to the agents */}
      <Paper elevation={0} sx={{ p: 2.5, borderRadius: '20px' }}>
        <TextField
          fullWidth
          multiline
          minRows={2}
          maxRows={8}
          label='What should the AI team work on?'
          placeholder='e.g. Add rate limiting to the login endpoint and write tests for it'
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              submit(true);
            }
          }}
        />
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mt: 1.5, flexWrap: 'wrap' }}>
          <Button size='small' startIcon={<TuneRoundedIcon />} onClick={() => setShowOptions((v) => !v)} color='inherit'>
            Options
          </Button>
          <Typography variant='caption' color='text.disabled' sx={{ display: { xs: 'none', sm: 'block' } }}>
            Ctrl+Enter to run now
          </Typography>
          <Box sx={{ flexGrow: 1 }} />
          <Button variant='outlined' startIcon={<PlaylistAddRoundedIcon />} disabled={!canSubmit} onClick={() => submit(false)}>
            Add to backlog
          </Button>
          <Tooltip title={busy ? 'A task is already running, so this is only added to the backlog. Press Run on it once the current task finishes.' : ''}>
            <span>
              <Button variant='contained' startIcon={<PlayArrowRoundedIcon />} disabled={!canSubmit} onClick={() => submit(true)}>
                {busy ? 'Add (busy)' : 'Run now'}
              </Button>
            </span>
          </Tooltip>
        </Box>
        <Collapse in={showOptions}>
          <Box sx={{ display: 'flex', gap: 3, alignItems: 'center', flexWrap: 'wrap', pt: 2 }}>
            <TextField size='small' label='Target directory' value={targetDirectory} onChange={(e) => setTargetDirectory(e.target.value)} sx={{ minWidth: 240, '& input': { fontFamily: 'monospace' } }} />
            <FormControlLabel control={<Switch checked={highImpact} onChange={(e) => setHighImpact(e.target.checked)} color='warning' />} label='Require human approval before changes are made' />
          </Box>
        </Collapse>

        <Box sx={{ mt: 2, pt: 1.5, borderTop: '1px solid rgba(255, 255, 255, 0.06)' }}>
          <QuickSuggestions
            kind='prompts'
            label='Quick Prompts:'
            fallback={FALLBACK_PROMPTS}
            onPick={(qp) => {
              setPrompt(qp.description);
              setHighImpact(qp.isHighImpact);
              setTargetDirectory(qp.targetDirectory || 'src');
            }}
          />
        </Box>
      </Paper>

      {/* What is happening right now */}
      <Paper elevation={0} sx={{ p: 2, px: 2.5, borderRadius: '16px', borderColor: busy ? 'primary.main' : undefined }}>
        {running ? (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
              <StatusIcon status='running' size={24} />
              <Box sx={{ minWidth: 0, flex: '1 1 280px' }}>
                <Typography variant='subtitle2' sx={{ fontWeight: 700 }} noWrap>
                  Working on: {running.title}
                </Typography>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mt: 0.5 }}>
                  <Chip
                    data-testid='banner-active-agent'
                    size='small'
                    icon={<Box sx={{ ...LIVE_PULSE_SX, ml: '6px !important' }} />}
                    label={
                      progress.activeAgent?.model
                        ? `Active Agent: ${bannerAgentName} · ${progress.activeAgent.model}`
                        : `Active Agent: ${bannerAgentName}`
                    }
                    onClick={() => progress.current && openInspector({ kind: 'step', id: progress.current.id })}
                    sx={{
                      height: 24,
                      fontWeight: 700,
                      fontSize: '0.74rem',
                      color: '#eef2ff',
                      backgroundColor: 'rgba(129,140,248,0.2)',
                      border: '1px solid rgba(129,140,248,0.48)',
                      cursor: progress.current ? 'pointer' : 'default',
                      '&:hover': { backgroundColor: 'rgba(129,140,248,0.3)' },
                    }}
                  />
                  <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 600 }}>
                    {progress.currentName} &middot; Step {progress.step} of {progress.total}
                  </Typography>
                  <Chip
                    data-testid='banner-elapsed-timer'
                    size='small'
                    variant='outlined'
                    label={fmtMs(bannerElapsedMs)}
                    sx={{
                      height: 22,
                      fontFamily: 'monospace',
                      fontSize: '0.7rem',
                      color: '#a5b4fc',
                      borderColor: 'rgba(129,140,248,0.32)',
                    }}
                  />
                </Box>
              </Box>
              <Button size='small' variant='outlined' startIcon={<VisibilityRoundedIcon />} onClick={() => openTask(running.id)}>
                Watch live
              </Button>
              {progress.current && (
                <Button size='small' color='inherit' onClick={() => openInspector({ kind: 'step', id: progress.current!.id })}>
                  Current step
                </Button>
              )}
            </Box>
            <PipelineStepper height={6} />
          </Box>
        ) : (
          <Typography variant='body2' color='text.secondary'>
            {tasks.some((t) => t.status === 'awaiting_approval')
              ? 'The team is paused and waiting for your approval on the board below.'
              : 'Idle. Nothing is running right now.'}
          </Typography>
        )}
      </Paper>

      {/* Profile filter: only on the personal assistant's board, which holds every profile's tasks */}
      {profiles.length > 1 && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }} aria-label='Filter by profile'>
          <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 700 }}>
            Profile
          </Typography>
          <Chip label={`All profiles (${everything.length})`} size='small' color={activeProfile === 'all' ? 'secondary' : 'default'} onClick={() => setProfileFilter('all')} sx={{ fontWeight: 700, cursor: 'pointer' }} />
          {profiles.map((profile) => (
            <Chip
              key={profile}
              label={`${profile} (${everything.filter((t) => t.app === profile).length})`}
              size='small'
              variant={activeProfile === profile ? 'filled' : 'outlined'}
              color={activeProfile === profile ? 'secondary' : 'default'}
              onClick={() => setProfileFilter(activeProfile === profile ? 'all' : profile)}
              sx={{ fontWeight: 600, cursor: 'pointer' }}
            />
          ))}
        </Box>
      )}

      {/* Kanban filter bar + compact horizontal column-jump strip */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Chip label={`All (${shown.length})`} size='small' color={statusFilter === 'all' ? 'primary' : 'default'} onClick={() => setStatusFilter('all')} sx={{ fontWeight: 700, cursor: 'pointer' }} />
          {visibleColumns.map((col) => {
            const count = shown.filter((t) => t.status === col.status).length;
            const isSelected = statusFilter === col.status;
            return (
              <Chip
                key={col.status}
                label={`${col.label} (${count})`}
                size='small'
                variant={isSelected ? 'filled' : 'outlined'}
                color={isSelected ? 'primary' : 'default'}
                onClick={() => setStatusFilter(isSelected ? 'all' : col.status)}
                sx={{ fontWeight: 600, cursor: 'pointer', borderColor: isSelected ? 'primary.main' : 'rgba(255, 255, 255, 0.12)' }}
              />
            );
          })}
        </Box>
        {statusFilter === 'all' ? (
          <Box
            data-testid='kanban-jump-strip'
            aria-label='Jump to column'
            sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}
          >
            <Typography variant='caption' color='text.disabled' sx={{ fontWeight: 700, mr: 0.5 }}>
              Jump:
            </Typography>
            {visibleColumns.map((col) => (
              <Button
                key={col.status}
                size='small'
                color='inherit'
                onClick={() => jumpToColumn(col.status)}
                sx={{
                  minWidth: 0,
                  px: 1,
                  py: 0.25,
                  fontSize: '0.72rem',
                  color: 'text.secondary',
                  borderRadius: '8px',
                  gap: 0.5,
                  '&:hover': { color: 'text.primary', backgroundColor: 'rgba(255,255,255,0.06)', transform: 'none' },
                }}
              >
                <Box sx={{ width: 7, height: 7, borderRadius: '50%', backgroundColor: col.color, flexShrink: 0 }} />
                {col.label}
              </Button>
            ))}
          </Box>
        ) : (
          <Button size='small' color='inherit' onClick={() => setStatusFilter('all')} sx={{ fontSize: '0.75rem' }}>
            Show all columns
          </Button>
        )}
      </Box>

      {/* Kanban horizontal single-row rail */}
      <Box
        ref={railRef}
        data-testid='kanban-rail'
        sx={
          statusFilter === 'all'
            ? {
                display: 'flex',
                flexDirection: 'row',
                flexWrap: 'nowrap',
                alignItems: 'flex-start',
                gap: 2,
                overflowX: 'auto',
                pb: 2,
                scrollSnapType: { xs: 'x mandatory', md: 'x proximity' },
                overscrollBehaviorX: 'contain',
                WebkitOverflowScrolling: 'touch',
              }
            : {
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
              }
        }
      >
        {visibleColumns.filter((col) => statusFilter === 'all' || col.status === statusFilter).map((col) => {
          const items = shown.filter((t) => t.status === col.status);
          const addDraft: TaskDraft | null = col.status === 'backlog' || col.status === 'todo' ? { runNow: false, status: col.status } : col.status === 'running' ? { runNow: true } : null;
          return (
            <Box
              key={col.status}
              ref={(el: HTMLDivElement | null) => {
                columnRefs.current[col.status] = el;
              }}
              data-testid={`kanban-column-${col.status}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(col.status);
              }}
              onDragLeave={() => setDragOver((d) => (d === col.status ? null : d))}
              onDrop={(e) => onDrop(e, col.status)}
              sx={{
                ...(statusFilter === 'all'
                  ? {
                      width: { xs: 'min(86vw, 330px)', sm: 320, xl: 340 },
                      minWidth: 300,
                      maxWidth: 360,
                      flexShrink: 0,
                      scrollSnapAlign: 'start',
                    }
                  : {
                      width: '100%',
                    }),
                borderRadius: '16px',
                minHeight: 220,
                maxHeight: 'calc(100vh - 260px)',
                backgroundColor: dragOver === col.status ? 'rgba(129,140,248,0.16)' : 'rgba(148,163,184,0.08)',
                border: '1px solid',
                borderColor: dragOver === col.status ? 'primary.main' : 'rgba(148,163,184,0.24)',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
              }}
            >
              {/* Sticky column header */}
              <Box
                data-testid={`kanban-column-header-${col.status}`}
                sx={{
                  position: 'sticky',
                  top: 0,
                  zIndex: 2,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  px: 1.5,
                  py: 1.25,
                  borderBottom: '1px solid rgba(148,163,184,0.14)',
                  backgroundColor: 'rgba(15, 23, 42, 0.82)',
                  backdropFilter: 'blur(8px)',
                  flexShrink: 0,
                }}
              >
                <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: col.color, flexShrink: 0 }} />
                <Typography variant='subtitle2' sx={{ fontWeight: 800 }} noWrap>
                  {col.label}
                </Typography>
                <Chip label={items.length} size='small' sx={{ height: 20, ml: 'auto', flexShrink: 0 }} />
                {addDraft && (
                  <Tooltip title={col.status === 'running' ? 'Add a task and run it now' : col.status === 'todo' ? 'Add a task to To Do' : 'Add a task to the backlog'}>
                    <IconButton size='small' aria-label={`Add task to ${col.label}`} onClick={() => setCreating(addDraft)}>
                      <AddRoundedIcon fontSize='small' />
                    </IconButton>
                  </Tooltip>
                )}
              </Box>

              {/* Per-column internal vertical scroll */}
              <Box
                data-testid={`kanban-column-body-${col.status}`}
                sx={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  p: 1.5,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 1.25,
                  overscrollBehaviorY: 'auto',
                }}
              >
                {col.status === 'backlog' && (
                  <TextField
                    size='small'
                    placeholder='Add a task and press Enter'
                    value={quickTitle}
                    onChange={(e) => setQuickTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        quickAdd();
                      }
                    }}
                    slotProps={{
                      htmlInput: { 'aria-label': 'Quick add a task to the backlog' },
                      input: {
                        endAdornment: (
                          <InputAdornment position='end'>
                            <IconButton size='small' aria-label='Add task' disabled={!quickTitle.trim()} onClick={quickAdd}>
                              <SubdirectoryArrowLeftRoundedIcon fontSize='small' />
                            </IconButton>
                          </InputAdornment>
                        ),
                      },
                    }}
                  />
                )}

                {items.length === 0 ? (
                  <Typography variant='caption' color='text.disabled' sx={{ py: 1 }}>
                    {col.hint}
                  </Typography>
                ) : (
                  items.map((t) => (t.external ? <DelegationCard key={t.id} task={t} /> : <TaskCard key={t.id} task={t} busy={busy} onEdit={setEditing} />))
                )}
              </Box>
            </Box>
          );
        })}
      </Box>

      {/* Recent activity */}
      <Paper elevation={0} sx={{ p: 2, px: 2.5, borderRadius: '16px' }}>
        <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 1 }}>
          Recent activity
        </Typography>
        {recentLogs.map((l) => (
          <Box key={l.id} sx={{ display: 'flex', gap: 1.5, py: 0.25 }}>
            <Typography variant='caption' color='text.disabled' sx={{ flexShrink: 0, fontFamily: 'monospace' }}>
              {l.timestamp}
            </Typography>
            <Typography variant='caption' color={l.level === 'error' ? 'error.light' : 'text.secondary'} noWrap>
              [{l.component}] {l.message}
            </Typography>
          </Box>
        ))}
      </Paper>

      <TaskEditorDialog open={Boolean(creating)} draft={creating ?? undefined} busy={busy} onClose={() => setCreating(null)} />
      <TaskEditorDialog open={Boolean(editing)} task={editing} busy={busy} onClose={() => setEditing(null)} />
    </Box>
  );
};

export default BoardScreen;
