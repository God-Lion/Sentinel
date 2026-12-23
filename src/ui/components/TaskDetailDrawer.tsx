import React from 'react';
import Box from '@mui/material/Box';
import Drawer from '@mui/material/Drawer';
import Typography from '@mui/material/Typography';
import { Markdown } from './Markdown.js';
import { RunTraceWaterfall } from './RunTraceWaterfall.js';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import Divider from '@mui/material/Divider';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import GavelRoundedIcon from '@mui/icons-material/GavelRounded';
import EditRoundedIcon from '@mui/icons-material/EditRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import ErrorRoundedIcon from '@mui/icons-material/ErrorRounded';
import PauseCircleFilledRoundedIcon from '@mui/icons-material/PauseCircleFilledRounded';
import RadioButtonUncheckedRoundedIcon from '@mui/icons-material/RadioButtonUncheckedRounded';
import { useTaskBoardStore, type BoardTask, type TaskStatus } from '../hooks/useTaskBoardStore.js';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { useNavigate } from 'react-router-dom';
import DescriptionRoundedIcon from '@mui/icons-material/DescriptionRounded';
import type { MnemoryArtifact } from '../../profiles/shared/mnemory_types.js';
import { AgentPipelinePath } from '../routes/path.js';
import { artifactsOfTask } from '../data/taskLinks.js';
import { useNow } from '../hooks/useNow.js';
import { prettyName } from '../data/pipelineMap.js';
import { resolveActiveAgent } from '../data/activeAgent.js';
import { StatusIcon, fmtMs, type ActivityStatus } from './StatusBits.js';
import { StopRunButton } from './StopRunButton.js';
import { TaskBriefCard } from './TaskBriefCard.js';
import { useBriefStore } from '../hooks/useBriefStore.js';

const STATUS_LABEL: Record<TaskStatus, { label: string; color: 'default' | 'primary' | 'warning' | 'success' | 'error' | 'info' }> = {
  backlog: { label: 'Backlog', color: 'default' },
  todo: { label: 'To Do', color: 'info' },
  running: { label: 'In progress', color: 'primary' },
  waiting_io: { label: 'Waiting I/O', color: 'info' },
  awaiting_approval: { label: 'Needs your approval', color: 'warning' },
  blocked_by_env: { label: 'Blocked (Env)', color: 'warning' },
  needs_human_elevation: { label: 'Needs Elevation', color: 'warning' },
  done: { label: 'Done', color: 'success' },
  failed: { label: 'Failed / rejected', color: 'error' },
  archived: { label: 'Archived', color: 'default' },
};

const ORIGIN_TEXT: Partial<Record<BoardTask['origin'], string>> = {
  agent: 'Made by an agent',
  'artifact-derivation': 'Derived from a run',
  goal: 'Planned for a goal',
  import: 'Imported from the browser',
};

const fmtDate = (iso: string) => new Date(iso).toLocaleString();

const fmtDuration = (from: string, to: string) => {
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return ms < 1000 ? `${Math.max(ms, 0)} ms` : `${(ms / 1000).toFixed(1)} s`;
};

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <Box sx={{ mb: 3 }}>
    <Typography variant='overline' sx={{ fontWeight: 800, color: 'primary.light', letterSpacing: '0.08em' }}>
      {title}
    </Typography>
    <Box sx={{ mt: 0.5 }}>{children}</Box>
  </Box>
);

const Bullets: React.FC<{ items: string[] }> = ({ items }) => (
  <Box component='ul' sx={{ pl: 2.5, m: 0 }}>
    {items.map((item, i) => (
      <Typography component='li' variant='body2' key={i} sx={{ mb: 0.5 }}>
        {item}
      </Typography>
    ))}
  </Box>
);

const Labeled: React.FC<{ label: string; text?: string }> = ({ label, text }) =>
  text ? (
    <Box sx={{ mb: 1.5 }}>
      <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary', display: 'block' }}>
        {label}
      </Typography>
      <Typography variant='body2'>{text}</Typography>
    </Box>
  ) : null;

const stepIcon = (status: string) => {
  switch (status) {
    case 'completed':
      return <CheckCircleRoundedIcon sx={{ fontSize: 18, color: 'success.main' }} />;
    case 'failed':
      return <ErrorRoundedIcon sx={{ fontSize: 18, color: 'error.main' }} />;
    case 'paused':
      return <PauseCircleFilledRoundedIcon sx={{ fontSize: 18, color: 'warning.main' }} />;
    default:
      return <RadioButtonUncheckedRoundedIcon sx={{ fontSize: 18, color: 'text.disabled' }} />;
  }
};

/** Step-by-step view of the run in progress. Each step opens the inspector for that step. */
const LiveProgress: React.FC<{ task: BoardTask }> = ({ task }) => {
  const dagNodes = useAgentPipelineStore((s) => s.dagNodes);
  const agentRuns = useAgentPipelineStore((s) => s.agentRuns);
  const catalog = useAgentPipelineStore((s) => s.catalog);
  const logs = useAgentPipelineStore((s) => s.logs);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  const now = useNow(true);

  const started = task.startedAt ? new Date(task.startedAt).getTime() : now;
  const liveLogs = logs.filter((l) => l.at >= started).slice(0, 30);
  const finished = dagNodes.filter((n) => n.status === 'completed').length;
  const activeAgent = resolveActiveAgent({ dagNodes, agentRuns, catalog, logs, task });

  return (
    <>
      <Section title={`Live progress (${finished}/${dagNodes.length} steps, ${fmtMs(now - started)})`}>
        {activeAgent && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 1.25 }}>
            <Chip
              data-testid='drawer-active-agent'
              size='small'
              color='primary'
              label={
                activeAgent.model
                  ? `Active Agent: ${activeAgent.names.join(', ')} · ${activeAgent.model}`
                  : `Active Agent: ${activeAgent.names.join(', ')}`
              }
              sx={{ fontWeight: 700, fontSize: '0.74rem' }}
            />
          </Box>
        )}
        {dagNodes.map((n) => {
          const working = Object.values(agentRuns).filter((r) => r.dagId === n.id && r.status === 'running');
          const st: ActivityStatus = n.status === 'idle' ? 'queued' : n.status;
          return (
            <Box
              key={n.id}
              role='button'
              tabIndex={0}
              onClick={() => openInspector({ kind: 'step', id: n.id })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openInspector({ kind: 'step', id: n.id });
                }
              }}
              sx={{ display: 'flex', gap: 1.25, alignItems: 'center', p: 1, mb: 0.5, borderRadius: '10px', border: '1px solid', borderColor: n.status === 'running' ? 'primary.main' : 'divider', cursor: 'pointer', '&:hover': { backgroundColor: 'rgba(255,255,255,0.04)' } }}
            >
              <StatusIcon status={st} size={18} />
              <Box sx={{ minWidth: 0, flexGrow: 1 }}>
                <Typography variant='body2' sx={{ fontWeight: 600 }}>
                  {n.id}. {n.name}
                </Typography>
                <Typography variant='caption' color='text.secondary' sx={{ display: 'block' }} noWrap>
                  {working.length > 0 ? `${working.map((w) => prettyName(w.name)).join(', ')} working` : n.outputSummary || (n.status === 'idle' ? 'Waiting' : n.status)}
                </Typography>
              </Box>
              {n.durationMs !== undefined && (
                <Typography variant='caption' color='text.disabled' sx={{ whiteSpace: 'nowrap' }}>
                  {fmtMs(n.durationMs)}
                </Typography>
              )}
              <ChevronRightRoundedIcon sx={{ color: 'text.disabled', fontSize: 18 }} />
            </Box>
          );
        })}
      </Section>
      <Section title='Live activity'>
        {liveLogs.length === 0 ? (
          <Typography variant='caption' color='text.disabled'>
            Waiting for the first event...
          </Typography>
        ) : (
          liveLogs.map((l) => (
            <Box key={l.id} sx={{ display: 'flex', gap: 1, py: 0.25 }}>
              <Typography variant='caption' color='text.disabled' sx={{ flexShrink: 0, fontFamily: 'monospace' }}>
                {l.timestamp}
              </Typography>
              <Typography variant='caption' color={l.level === 'error' ? 'error.light' : 'text.secondary'} sx={{ wordBreak: 'break-word' }}>
                [{l.component}] {l.message}
              </Typography>
            </Box>
          ))
        )}
      </Section>
    </>
  );
};

interface DrawerProps {
  task: BoardTask | null;
  onClose: () => void;
  onEdit?: (task: BoardTask) => void;
}

export const TaskDetailDrawer: React.FC<DrawerProps> = ({ task, onClose, onEdit }) => {
  const r = task?.result;
  const status = task ? STATUS_LABEL[task.status] : null;
  const settings = useTaskBoardStore((s) => s.settings);
  const busy = useTaskBoardStore((s) => s.tasks.filter((t) => t.status === 'running').length >= (s.settings?.maxConcurrentTasks ?? 1));
  const runTask = useTaskBoardStore((s) => s.runTask);
  const reviewTask = useTaskBoardStore((s) => s.reviewTask);
  const openTask = useTaskBoardStore((s) => s.openTask);
  const allTasks = useTaskBoardStore((s) => s.tasks);
  // Where the task came from, and the follow-up work that came out of it
  const parent = task?.parentTaskId ? allTasks.find((t) => t.id === task.parentTaskId) : undefined;
  const children = task ? allTasks.filter((t) => t.parentTaskId === task.id) : [];
  // What the local models prepared while the system was quiet: only for an idea still waiting, since once it runs the run says it all
  const brief = useBriefStore((s) => (task && (task.status === 'backlog' || task.status === 'todo') ? s.byTask[task.id] : undefined));
  const refreshBriefs = useBriefStore((s) => s.refresh);
  const waitingTaskId = task && (task.status === 'backlog' || task.status === 'todo') ? task.id : undefined;
  React.useEffect(() => {
    if (waitingTaskId) void refreshBriefs(); // the drawer can be opened from a screen that has not asked for briefs
  }, [waitingTaskId, refreshBriefs]);
  const lastRunId = useAgentPipelineStore((s) => s.activeInitiative?.initiativeId);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  // The inspector shows the most recent run, so only that task's steps can be opened.
  const stepsOpenable = Boolean(task && task.id === lastRunId);

  // What the run saved to Agent Memory (PRD, architecture, design...), found by the task id the backend recorded on each
  const navigate = useNavigate();
  const allArtifacts = useAgentPipelineStore((s) => s.artifacts);
  const refreshArtifacts = useAgentPipelineStore((s) => s.refreshArtifacts);
  const selectArtifact = useAgentPipelineStore((s) => s.selectArtifact);
  const taskId = task?.id;
  const taskStatus = task?.status;
  const hasAttachments = (task?.referenceArtifactIds?.length ?? 0) > 0;
  const lastArtifactRefreshKey = React.useRef<string>('');
  React.useEffect(() => {
    if (!taskId || !taskStatus) {
      lastArtifactRefreshKey.current = '';
      return;
    }
    if ((taskStatus !== 'backlog' && taskStatus !== 'todo') || hasAttachments) {
      const key = `${taskId}:${taskStatus}:${hasAttachments ? 1 : 0}`;
      if (lastArtifactRefreshKey.current === key) return;
      lastArtifactRefreshKey.current = key;
      void refreshArtifacts();
    }
  }, [taskId, taskStatus, hasAttachments, refreshArtifacts]);
  const linked = task ? artifactsOfTask(allArtifacts, task.id) : [];
  // Recorded when the run ended, but gone from memory since (deleted, or the backend restarted)
  const missing = (task?.artifactIds ?? []).filter((id) => !linked.some((a) => a.artifactId === id));
  // What the operator attached for the agents to read (as opposed to what the run produced)
  const attachedIds = task?.referenceArtifactIds ?? [];
  const attached = attachedIds.map((id) => allArtifacts.find((a) => a.artifactId === id));
  const openArtifact = (artifact: MnemoryArtifact) => {
    selectArtifact(artifact);
    onClose();
    navigate(`${AgentPipelinePath.missionControl}?tools=artifacts`);
  };

  return (
    <Drawer
      anchor='right'
      open={Boolean(task)}
      onClose={onClose}
      slotProps={{ paper: { sx: { width: { xs: '100%', sm: 560 }, p: 3, backgroundColor: '#0b1220', backgroundImage: 'none' } } }}
    >
      {task && status && (
        <>
          <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, mb: 1 }}>
            <Box sx={{ flexGrow: 1, minWidth: 0 }}>
              <Chip label={status.label} color={status.color} size='small' sx={{ mb: 1 }} />
              <Typography variant='h6' sx={{ lineHeight: 1.3 }}>
                {task.title}
              </Typography>
              <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
                {task.id}
              </Typography>
            </Box>
            <IconButton aria-label='Close details' onClick={onClose}>
              <CloseRoundedIcon />
            </IconButton>
          </Box>
          <Divider sx={{ mb: 2 }} />

          <Box sx={{ display: 'flex', gap: 1, mb: 2, flexWrap: 'wrap' }}>
            {(task.status === 'backlog' || task.status === 'todo') && (
              <Button size='small' variant='contained' startIcon={<PlayArrowRoundedIcon />} disabled={busy} onClick={() => void runTask(task.id)}>
                {busy ? `Concurrency limit (${settings?.maxConcurrentTasks ?? 1}) reached` : 'Run now'}
              </Button>
            )}
            {task.status === 'blocked_by_env' && (
              <Button size='small' variant='contained' color='warning' startIcon={<PlayArrowRoundedIcon />} disabled={busy} onClick={() => void runTask(task.id)}>
                {busy ? `Concurrency limit (${settings?.maxConcurrentTasks ?? 1}) reached` : 'Retry now'}
              </Button>
            )}
            {task.status === 'running' && <StopRunButton taskId={task.id} title={task.title} />}
            {task.status === 'awaiting_approval' && (
              <Button size='small' variant='contained' color='warning' startIcon={<GavelRoundedIcon />} disabled={busy} onClick={() => reviewTask(task.id)}>
                Review and decide
              </Button>
            )}
            {onEdit && task.status !== 'running' && (
              <Button size='small' variant='outlined' startIcon={<EditRoundedIcon />} onClick={() => onEdit(task)}>
                Edit
              </Button>
            )}
          </Box>

          {(task.status === 'backlog' || task.status === 'todo') && !r && (
            <Alert severity='info' sx={{ mb: 2 }}>
              This task hasn&apos;t run yet. A full write-up appears here once the team has worked on it.
            </Alert>
          )}
          {task.status === 'done' && !r && (
            <Alert severity='info' sx={{ mb: 2 }}>
              This task finished before detailed write-ups were recorded. Requeue and run it again to get one.
            </Alert>
          )}
          {task.status === 'running' && <LiveProgress task={task} />}
          {task.status === 'failed' && task.note && (
            <Alert severity='error' sx={{ mb: 2 }}>
              {task.note}
            </Alert>
          )}
          {task.status === 'blocked_by_env' && (
            <Alert severity='warning' sx={{ mb: 2 }}>
              {task.note || 'Waiting on a local environment dependency before retrying.'}
            </Alert>
          )}
          {task.status === 'awaiting_approval' && (
            <Alert severity='warning' sx={{ mb: 2 }}>
              Paused at the {task.approverRole || 'human'} approval gate. Nothing has been changed yet. Use Review and decide to approve or reject.
            </Alert>
          )}

          <Section title='Request'>
            <Typography variant='body2' sx={{ whiteSpace: 'pre-wrap' }}>
              {task.description}
            </Typography>
            <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', mt: 1.5 }}>
              <Chip size='small' label={`Target: ${task.targetDirectory}`} sx={{ fontFamily: 'monospace' }} />
              <Chip size='small' variant='outlined' label={`Budget: $${task.budgetUsd.toLocaleString()}`} />
              {task.highImpact && <Chip size='small' color='warning' variant='outlined' label={task.approvalLabel || (task.approverRole ? `${task.approverRole} gate` : 'Approval gate')} />}
              {task.autonomous && !task.highImpact && <Chip size='small' color='success' variant='outlined' label='Autonomous delegation' />}
              {task.assignee && <Chip size='small' color='info' variant='outlined' label={task.assignee.kind === 'team' ? 'Studio team' : `${prettyName(task.assignee.agentId)} alone`} />}
              {ORIGIN_TEXT[task.origin] && <Chip size='small' variant='outlined' label={ORIGIN_TEXT[task.origin]} />}
              {task.totalTokens > 0 && <Chip size='small' variant='outlined' label={`Used ${task.totalTokens.toLocaleString()} tokens (~$${task.costUsd.toFixed(2)})`} />}
            </Box>
            {(parent || children.length > 0) && (
              <Box sx={{ mt: 1.5, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                {task.parentTaskId && (
                  <Typography variant='caption' color='text.secondary'>
                    Came from{' '}
                    {parent ? (
                      <Button size='small' sx={{ py: 0, minWidth: 0, textTransform: 'none' }} onClick={() => openTask(parent.id)}>
                        {parent.title}
                      </Button>
                    ) : (
                      <span style={{ fontFamily: 'monospace' }}>{task.parentTaskId}</span>
                    )}
                  </Typography>
                )}
                {children.length > 0 && (
                  <>
                    <Typography variant='caption' color='text.secondary'>
                      Follow-up tasks ({children.length})
                    </Typography>
                    {children.map((child) => (
                      <Box key={child.id} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <Chip size='small' label={STATUS_LABEL[child.status].label} color={STATUS_LABEL[child.status].color} sx={{ height: 20, fontSize: '0.68rem' }} />
                        <Button size='small' sx={{ py: 0, minWidth: 0, justifyContent: 'flex-start', textTransform: 'none' }} onClick={() => openTask(child.id)}>
                          {child.title}
                        </Button>
                      </Box>
                    ))}
                  </>
                )}
              </Box>
            )}
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mt: 1 }}>
              Created {fmtDate(task.createdAt)}
              {r && ` · ran ${fmtDate(r.startedAt)} · took ${fmtDuration(r.startedAt, r.finishedAt)}`}
            </Typography>
          </Section>

          {brief && (
            <Section title='Brief'>
              <TaskBriefCard brief={brief} />
            </Section>
          )}

          {attachedIds.length > 0 && (
            <Section title={`Reference artifacts (${attachedIds.length})`}>
              <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 0.75 }}>
                Attached by the operator: the agents read these before they start.
              </Typography>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                {attachedIds.map((id, i) => {
                  const a = attached[i];
                  if (!a) {
                    return (
                      <Typography key={id} variant='caption' color='text.disabled' sx={{ fontFamily: 'monospace' }}>
                        {id} (no longer in Agent Memory; the run goes on without it)
                      </Typography>
                    );
                  }
                  return (
                    <Box
                      key={id}
                      role='button'
                      tabIndex={0}
                      onClick={() => openArtifact(a)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openArtifact(a);
                        }
                      }}
                      sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 1, borderRadius: '8px', cursor: 'pointer', border: '1px solid rgba(255,255,255,0.08)', '&:hover': { backgroundColor: 'rgba(255,255,255,0.05)' } }}
                    >
                      <DescriptionRoundedIcon sx={{ fontSize: 18, color: 'info.light' }} />
                      <Typography variant='body2' sx={{ flexGrow: 1, minWidth: 0 }} noWrap>
                        {a.title}
                      </Typography>
                      <Chip size='small' label={`v${a.version || 1}`} sx={{ height: 20, fontSize: '0.68rem' }} />
                      <ChevronRightRoundedIcon fontSize='small' sx={{ color: 'text.disabled' }} />
                    </Box>
                  );
                })}
              </Box>
            </Section>
          )}

          {(linked.length > 0 || missing.length > 0) && (
            <Section title={`Artifacts (${linked.length})`}>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                {linked.map((a) => (
                  <Box
                    key={a.artifactId}
                    role='button'
                    tabIndex={0}
                    onClick={() => openArtifact(a)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openArtifact(a);
                      }
                    }}
                    sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 1, borderRadius: '8px', cursor: 'pointer', border: '1px solid rgba(255,255,255,0.08)', '&:hover': { backgroundColor: 'rgba(255,255,255,0.05)' } }}
                  >
                    <DescriptionRoundedIcon sx={{ fontSize: 18, color: 'primary.light' }} />
                    <Typography variant='body2' sx={{ flexGrow: 1, minWidth: 0 }} noWrap>
                      {a.title}
                    </Typography>
                    <Chip size='small' label={`v${a.version || 1}`} sx={{ height: 20, fontSize: '0.68rem' }} />
                    <ChevronRightRoundedIcon fontSize='small' sx={{ color: 'text.disabled' }} />
                  </Box>
                ))}
                {missing.map((id) => (
                  <Typography key={id} variant='caption' color='text.disabled' sx={{ fontFamily: 'monospace' }}>
                    {id} (no longer in Agent Memory)
                  </Typography>
                ))}
              </Box>
            </Section>
          )}

          {r && (
            <>
              <Section title='Outcome'>
                <Markdown>{r.summary || 'No summary was produced.'}</Markdown>
              </Section>

              {r.mutatedFiles.length > 0 && (
                <Section title={`Files changed (${r.mutatedFiles.length})`}>
                  {r.mutatedFiles.map((f) => (
                    <Typography key={f} variant='body2' sx={{ fontFamily: 'monospace', fontSize: '0.8rem' }}>
                      {f}
                    </Typography>
                  ))}
                </Section>
              )}

              {r.claudeCodeOutput && (
                <Section title='Claude Code output'>
                  <Box component='pre' sx={{ m: 0, p: 1.5, borderRadius: '8px', backgroundColor: 'rgba(0,0,0,0.35)', fontSize: '0.75rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 220, overflow: 'auto' }}>
                    {r.claudeCodeOutput}
                  </Box>
                </Section>
              )}

              {r.steps.length > 0 && (
                <Section title='What each step did'>
                  {r.steps.map((s) => {
                    // A step the server recorded is a bare node name; only one the pipeline view named can be opened in the inspector
                    const openable = stepsOpenable && s.stage !== undefined;
                    return (
                    <Box
                      key={s.id}
                      role={openable ? 'button' : undefined}
                      tabIndex={openable ? 0 : undefined}
                      onClick={openable ? () => openInspector({ kind: 'step', id: s.id }) : undefined}
                      sx={{ display: 'flex', gap: 1.25, py: 0.75, borderRadius: '8px', cursor: openable ? 'pointer' : 'default', '&:hover': openable ? { backgroundColor: 'rgba(255,255,255,0.04)' } : undefined }}
                    >
                      {stepIcon(s.status)}
                      <Box sx={{ minWidth: 0 }}>
                        <Typography variant='body2' sx={{ fontWeight: 600 }}>
                          {s.stage === undefined ? prettyName(s.name) : s.name}
                        </Typography>
                        <Typography variant='caption' color='text.secondary'>
                          {s.outputSummary || (s.status === 'idle' ? 'Not reached' : s.status)}
                        </Typography>
                      </Box>
                    </Box>
                    );
                  })}
                </Section>
              )}

              {r.brief && (
                <Section title='Consensus & review'>
                  {r.brief.assessments && Object.entries(r.brief.assessments).map(([k, v]) => (
                    <Labeled key={k} label={k} text={String(v)} />
                  ))}
                  {!r.brief.assessments && (
                    <>
                      {r.brief.executiveAssessment && (
                        <Labeled label='Executive Assessment' text={r.brief.executiveAssessment} />
                      )}
                      {r.brief.technicalAssessment && (
                        <Labeled label='Technical Assessment' text={r.brief.technicalAssessment} />
                      )}
                      {r.brief.securityAssessment && (
                        <Labeled label='Security Assessment' text={r.brief.securityAssessment} />
                      )}
                      {r.brief.resourceAssessment && (
                        <Labeled label='Resource Assessment' text={r.brief.resourceAssessment} />
                      )}
                    </>
                  )}
                  {r.brief.assessment && <Labeled label='Assessment' text={r.brief.assessment} />}
                  {r.brief.actionRequired && <Labeled label='Action required' text={r.brief.actionRequired} />}
                  <Typography variant='caption' color='text.secondary'>
                    Estimated token cost: {(r.brief.estimatedTokenCost ?? 0).toLocaleString()}
                  </Typography>
                </Section>
              )}

              {r.prd && (
                <Section title='Product requirements'>
                  <Typography variant='body2' sx={{ mb: 1 }}>
                    {r.prd.executiveSummary}
                  </Typography>
                  {r.prd.userStories.length > 0 && (
                    <>
                      <Typography variant='caption' sx={{ fontWeight: 700 }}>User stories</Typography>
                      <Bullets items={r.prd.userStories} />
                    </>
                  )}
                  {r.prd.acceptanceCriteria.length > 0 && (
                    <>
                      <Typography variant='caption' sx={{ fontWeight: 700, display: 'block', mt: 1 }}>Acceptance criteria</Typography>
                      <Bullets items={r.prd.acceptanceCriteria} />
                    </>
                  )}
                </Section>
              )}

              {r.architectureSpec && (
                <Section title='Architecture'>
                  <Typography variant='body2' sx={{ mb: 1 }}>
                    {r.architectureSpec.interfaceSpecifications}
                  </Typography>
                  <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mb: 1 }}>
                    {r.architectureSpec.subsystemsImpacted.map((s) => (
                      <Chip key={s} label={s} size='small' variant='outlined' />
                    ))}
                  </Box>
                  {r.architectureSpec.engineeringDirectives.length > 0 && <Bullets items={r.architectureSpec.engineeringDirectives} />}
                  <Labeled label='Risk & security mitigations' text={r.architectureSpec.riskAndSecurityMitigations} />
                </Section>
              )}

              {r.design && (
                <Section title='Design'>
                  <Typography variant='body2' sx={{ mb: 0.5 }}>
                    {r.design.designSystemPreset} &middot; {r.design.wcagCompliance}
                  </Typography>
                  {r.design.componentGuidelines.length > 0 && <Bullets items={r.design.componentGuidelines} />}
                </Section>
              )}

              {r.qualityGate && (
                <Section title='Quality gate'>
                  <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', mb: 1 }}>
                    <Chip size='small' color={r.qualityGate.passed ? 'success' : 'error'} label={r.qualityGate.passed ? 'Passed' : 'Failed'} />
                    <Chip size='small' variant='outlined' color={r.qualityGate.zeroTrustAuditPassed ? 'success' : 'error'} label={`Zero-Trust audit: ${r.qualityGate.zeroTrustAuditPassed ? 'passed' : 'flagged'}`} />
                    <Chip size='small' variant='outlined' color={r.qualityGate.testValidationPassed ? 'success' : 'error'} label={`Tests: ${!r.qualityGate.testValidationPassed ? 'failed' : r.qualityGate.verificationSkipped ? 'not run' : 'passed'}`} />
                  </Box>
                  {r.qualityGate.findings.length > 0 && <Bullets items={r.qualityGate.findings} />}
                  <Labeled label='Remediation' text={r.qualityGate.remediationSummary} />
                </Section>
              )}

              {r.audit && (
                <Section title='Audit record'>
                  <Typography variant='caption' color='text.secondary'>
                    Executed {fmtDate(r.audit.executedAt)}
                  </Typography>
                </Section>
              )}

              {r.activity.length > 0 && (
                <Section title='Activity log'>
                  {r.activity.map((l) => (
                    <Box key={l.id} sx={{ display: 'flex', gap: 1, py: 0.25 }}>
                      <Typography variant='caption' color='text.disabled' sx={{ flexShrink: 0, fontFamily: 'monospace' }}>
                        {l.timestamp}
                      </Typography>
                      <Typography variant='caption' color={l.level === 'error' ? 'error.light' : l.level === 'security' ? 'info.light' : 'text.secondary'}>
                        [{l.component}] {l.message}
                      </Typography>
                    </Box>
                  ))}
                </Section>
              )}
            </>
          )}

          {(Boolean(task.startedAt) || Boolean(r) || task.status === 'running' || task.status === 'awaiting_approval' || task.status === 'done' || task.status === 'failed') && (
            <RunTraceWaterfall initiativeId={task.id} />
          )}
        </>
      )}
    </Drawer>
  );
};
