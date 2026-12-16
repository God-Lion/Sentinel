import React from 'react';
import { useNavigate } from 'react-router-dom';
import Box from '@mui/material/Box';
import Drawer from '@mui/material/Drawer';
import Typography from '@mui/material/Typography';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Divider from '@mui/material/Divider';
import Alert from '@mui/material/Alert';
import Accordion from '@mui/material/Accordion';
import AccordionSummary from '@mui/material/AccordionSummary';
import AccordionDetails from '@mui/material/AccordionDetails';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import BuildRoundedIcon from '@mui/icons-material/BuildRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import {
  useAgentPipelineStore,
  type AgentRunState,
  type DagNodeState,
  type UiLogEntry,
} from '../hooks/useAgentPipelineStore.js';
import { useNow } from '../hooks/useNow.js';
import { membersOfStep, prettyName } from '../data/pipelineMap.js';
import { findRosterAgent } from '../data/studioRoster.js';
import { useRoster } from '../hooks/useRoster.js';
import { AgentPipelinePath } from '../routes/path.js';
import { StatusIcon, STATUS_META, fmtClock, fmtMs, type ActivityStatus } from './StatusBits.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { stripMarkdown } from '../utils/markdown.js';
import { Markdown } from './Markdown.js';

const Section: React.FC<{ title: string; right?: React.ReactNode; children: React.ReactNode }> = ({ title, right, children }) => (
  <Box sx={{ mb: 3 }}>
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
      <Typography variant='overline' sx={{ fontWeight: 800, color: 'primary.light', letterSpacing: '0.08em', flexGrow: 1 }}>
        {title}
      </Typography>
      {right}
    </Box>
    <Box sx={{ mt: 0.5 }}>{children}</Box>
  </Box>
);

const Mono: React.FC<{ children: React.ReactNode; maxHeight?: number }> = ({ children, maxHeight = 300 }) => (
  <Box
    component='pre'
    sx={{ m: 0, p: 1.5, borderRadius: '8px', backgroundColor: 'rgba(0,0,0,0.35)', fontSize: '0.76rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight, overflow: 'auto', fontFamily: 'monospace' }}
  >
    {children}
  </Box>
);

const LogList: React.FC<{ logs: UiLogEntry[]; empty: string }> = ({ logs, empty }) =>
  logs.length === 0 ? (
    <Typography variant='caption' color='text.disabled'>
      {empty}
    </Typography>
  ) : (
    <Box sx={{ maxHeight: 260, overflow: 'auto' }}>
      {logs.map((l) => (
        <Box key={l.id} sx={{ display: 'flex', gap: 1, py: 0.25 }}>
          <Typography variant='caption' color='text.disabled' sx={{ flexShrink: 0, fontFamily: 'monospace' }}>
            {l.timestamp}
          </Typography>
          <Typography variant='caption' color={l.level === 'error' ? 'error.light' : l.level === 'security' ? 'info.light' : l.level === 'warn' ? 'warning.light' : 'text.secondary'} sx={{ wordBreak: 'break-word' }}>
            [{l.component}] {l.message}
          </Typography>
        </Box>
      ))}
    </Box>
  );

const copy = (text: string) => void copyToClipboard(text);

const dagStatus = (node: DagNodeState, running: boolean): ActivityStatus =>
  node.status === 'idle' && running ? 'queued' : node.status;

const ToolCalls: React.FC<{ run?: AgentRunState }> = ({ run }) =>
  !run || run.toolCalls.length === 0 ? (
    <Typography variant='caption' color='text.disabled'>
      No tools called{run?.status === 'running' ? ' yet' : ''}.
    </Typography>
  ) : (
    <Box>
      {run.toolCalls.map((c) => (
        <Box key={c.id} sx={{ display: 'flex', gap: 1, alignItems: 'baseline', py: 0.4 }}>
          <BuildRoundedIcon sx={{ fontSize: 13, color: 'text.disabled', alignSelf: 'center' }} />
          <Typography variant='caption' sx={{ fontFamily: 'monospace', fontWeight: 700 }}>
            {c.tool}
          </Typography>
          <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace', wordBreak: 'break-all', flexGrow: 1 }}>
            {c.args}
          </Typography>
          <Typography variant='caption' color='text.disabled' sx={{ flexShrink: 0 }}>
            {fmtClock(c.at)}
          </Typography>
        </Box>
      ))}
    </Box>
  );

const StepView: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const node = useAgentPipelineStore((s) => s.dagNodes.find((n) => n.id === id));
  const agentRuns = useAgentPipelineStore((s) => s.agentRuns);
  const logs = useAgentPipelineStore((s) => s.logs);
  const executionState = useAgentPipelineStore((s) => s.executionState);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  const stepIndex = useAgentPipelineStore((s) => s.stepIndex);
  const roster = useRoster();
  const now = useNow(node?.status === 'running');

  if (!node) return null;
  const status = dagStatus(node, executionState === 'running');
  const meta = STATUS_META[status];

  const expected = membersOfStep(stepIndex, id);
  const seen = Object.values(agentRuns).filter((r) => r.dagId === id).map((r) => r.name);
  const members = [...new Set([...expected, ...seen])].filter((name) => name.endsWith('Agent') || agentRuns[name]);
  const running = members.map((m) => agentRuns[m]).filter((r) => r?.status === 'running');
  const lastTool = running.flatMap((r) => r.toolCalls).sort((a, b) => b.at - a.at)[0];
  const hasQualityGate = expected.includes('QualityGateNode');
  const stepLogs = logs.filter((l) => members.includes(l.component) || (node.kind === 'approval' && l.component === 'GovernanceGate') || (hasQualityGate && l.component === 'QualityGate')).slice(0, 40);
  const elapsed = node.startedAt ? (node.finishedAt ?? now) - node.startedAt : undefined;

  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, mb: 1 }}>
        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
          <Box sx={{ display: 'flex', gap: 0.75, mb: 1 }}>
            <Chip label={meta.label} color={meta.color} size='small' />
            <Chip label={node.stage} variant='outlined' size='small' />
            {elapsed !== undefined && <Chip label={fmtMs(elapsed)} variant='outlined' size='small' />}
          </Box>
          <Typography variant='h6' sx={{ lineHeight: 1.3 }}>
            Step {id}: {node.name}
          </Typography>
        </Box>
        <IconButton aria-label='Close inspector' onClick={() => openInspector(null)}>
          <CloseRoundedIcon />
        </IconButton>
      </Box>
      <Divider sx={{ mb: 2 }} />

      <Section title='What is happening'>
        {status === 'running' && (
          <Alert icon={<StatusIcon status='running' size={20} />} severity='info'>
            {running.length > 0
              ? `${running.map((r) => prettyName(r.name)).join(', ')} ${running.length === 1 ? 'is' : 'are'} working on this step.`
              : 'The step is running.'}
            {lastTool && (
              <Typography component='div' variant='caption' sx={{ fontFamily: 'monospace', mt: 0.5 }}>
                Latest tool: {lastTool.tool}({lastTool.args})
              </Typography>
            )}
          </Alert>
        )}
        {status === 'paused' && (
          <Alert
            severity='warning'
            action={
              <Button color='inherit' size='small' onClick={() => { openInspector(null); navigate(AgentPipelinePath.board); }}>
                Open board
              </Button>
            }
          >
            Paused at the approval gate. Nothing has been changed yet. Approve or reject the task on the board.
          </Alert>
        )}
        {status === 'completed' && <Alert severity='success'>Finished{node.durationMs ? ` in ${fmtMs(node.durationMs)}` : ''}.</Alert>}
        {status === 'failed' && <Alert severity='error'>{node.outputSummary || 'This step failed.'}</Alert>}
        {(status === 'idle' || status === 'queued') && (
          <Alert severity='info' icon={<StatusIcon status={status} size={20} />}>
            {status === 'queued' ? 'Waiting for the earlier steps to finish.' : 'Not started. Run a task to see this step work.'}
          </Alert>
        )}
        <Typography variant='body2' color='text.secondary' sx={{ mt: 1.5 }}>
          {node.description}
        </Typography>
      </Section>

      {members.length > 0 && (
        <Section title={`Agents in this step (${members.length})`}>
          {members.map((name) => {
            const run = agentRuns[name];
            let st: ActivityStatus = run ? run.status : executionState === 'running' ? 'queued' : 'idle';
            // The approval gate "finishes" its code when it suspends, but the human has not decided yet
            if (node.status === 'paused' && /Approval/i.test(name)) st = 'paused';
            const profile = findRosterAgent(roster, name);
            return (
              <Box
                key={name}
                role='button'
                tabIndex={0}
                onClick={() => openInspector({ kind: 'agent', id: name })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openInspector({ kind: 'agent', id: name });
                  }
                }}
                sx={{ display: 'flex', gap: 1.25, alignItems: 'center', p: 1.25, mb: 0.75, borderRadius: '10px', border: '1px solid', borderColor: st === 'running' ? 'primary.main' : 'divider', cursor: 'pointer', '&:hover': { backgroundColor: 'rgba(255,255,255,0.04)' } }}
              >
                <StatusIcon status={st} />
                <Box sx={{ minWidth: 0, flexGrow: 1 }}>
                  <Typography variant='body2' sx={{ fontWeight: 700 }}>
                    {profile?.name ?? prettyName(name)}
                    {run && run.attempts > 1 && (
                      <Typography component='span' variant='caption' color='text.secondary'>
                        {' '}
                        &middot; run {run.attempts}
                      </Typography>
                    )}
                  </Typography>
                  <Typography variant='caption' color='text.secondary' sx={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                    {(run?.summary && stripMarkdown(run.summary)) || (st === 'running' ? 'Working...' : STATUS_META[st].label)}
                  </Typography>
                </Box>
                {run && run.toolCalls.length > 0 && <Chip size='small' variant='outlined' label={`${run.toolCalls.length} tool${run.toolCalls.length === 1 ? '' : 's'}`} />}
                <ChevronRightRoundedIcon sx={{ color: 'text.disabled' }} />
              </Box>
            );
          })}
        </Section>
      )}

      {node.outputSummary && status !== 'failed' && (
        <Section title='Step result'>
          <Typography variant='body2'>{node.outputSummary}</Typography>
        </Section>
      )}

      <Section title='Live log'>
        <LogList logs={stepLogs} empty='Nothing logged for this step yet.' />
      </Section>
    </>
  );
};

const AgentView: React.FC<{ id: string }> = ({ id }) => {
  const run = useAgentPipelineStore((s) => s.agentRuns[id]);
  const logs = useAgentPipelineStore((s) => s.logs);
  const executionState = useAgentPipelineStore((s) => s.executionState);
  const stepId = useAgentPipelineStore((s) => s.stepIndex[id]);
  const stepNode = useAgentPipelineStore((s) => s.dagNodes.find((n) => n.id === stepId));
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  const roster = useRoster();
  const now = useNow(run?.status === 'running');

  const profile = findRosterAgent(roster, id);
  const status: ActivityStatus = run ? run.status : executionState === 'running' && stepId ? 'queued' : 'idle';
  const meta = STATUS_META[status];
  const elapsed = run ? (run.finishedAt ?? now) - run.startedAt : undefined;
  const lastTool = run?.toolCalls[run.toolCalls.length - 1];
  const agentLogs = logs.filter((l) => l.component === id).slice(0, 40);
  const accent = profile?.accentColor ?? '#818cf8';

  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, mb: 1 }}>
        <Box sx={{ width: 44, height: 44, borderRadius: '12px', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: accent, backgroundColor: `${accent}18`, border: `1px solid ${accent}40` }}>
          {profile?.icon ?? <StatusIcon status={status} />}
        </Box>
        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
          <Box sx={{ display: 'flex', gap: 0.75, mb: 0.75, flexWrap: 'wrap' }}>
            <Chip label={meta.label} color={meta.color} size='small' />
            {profile && <Chip label={profile.model} size='small' variant='outlined' sx={{ fontFamily: 'monospace' }} />}
            {elapsed !== undefined && <Chip label={fmtMs(elapsed)} size='small' variant='outlined' />}
          </Box>
          <Typography variant='h6' sx={{ lineHeight: 1.3 }}>
            {profile?.name ?? prettyName(id)}
          </Typography>
          <Typography variant='caption' color='text.secondary'>
            {profile?.role ?? id}
          </Typography>
        </Box>
        <IconButton aria-label='Close inspector' onClick={() => useAgentPipelineStore.getState().openInspector(null)}>
          <CloseRoundedIcon />
        </IconButton>
      </Box>
      <Divider sx={{ mb: 2 }} />

      <Section title='What is happening'>
        {status === 'running' && (
          <Alert icon={<StatusIcon status='running' size={20} />} severity='info'>
            Working for {fmtMs(elapsed ?? 0)}
            {run && run.attempts > 1 ? ` (run ${run.attempts})` : ''}.
            {lastTool && (
              <Typography component='div' variant='caption' sx={{ fontFamily: 'monospace', mt: 0.5 }}>
                Latest tool: {lastTool.tool}({lastTool.args})
              </Typography>
            )}
          </Alert>
        )}
        {status === 'completed' && (
          <Alert severity='success'>
            Finished in {fmtMs(elapsed ?? 0)}
            {run?.cached ? ' (reused the output you already approved).' : '.'}
          </Alert>
        )}
        {status === 'failed' && <Alert severity='error'>{run?.summary || 'This agent failed.'}</Alert>}
        {status === 'queued' && <Alert severity='info' icon={<StatusIcon status='queued' size={20} />}>Waiting for its turn in the pipeline.</Alert>}
        {status === 'idle' && (
          <Alert severity='info' icon={<StatusIcon status='idle' size={20} />}>
            {stepId ? 'Standing by. This agent has not been called in the current run.' : 'Standing by. This engine is called on demand by other agents, so it has no step of its own.'}
          </Alert>
        )}
        {stepNode && (
          <Button size='small' sx={{ mt: 1 }} endIcon={<ChevronRightRoundedIcon />} onClick={() => openInspector({ kind: 'step', id: stepNode.id })}>
            Part of step {stepNode.id}: {stepNode.name}
          </Button>
        )}
      </Section>

      {run && (
        <Section title={`Tools used (${run.toolCalls.length})`}>
          <ToolCalls run={run} />
        </Section>
      )}

      {run?.output && (
        <Section
          title='Output'
          right={
            <IconButton size='small' aria-label='Copy output' onClick={() => copy(run.output ?? '')}>
              <ContentCopyRoundedIcon sx={{ fontSize: 16 }} />
            </IconButton>
          }
        >
          {/* Structured (JSON) output stays monospace; prose is markdown */}
          {/^\s*[[{]/.test(run.output) ? <Mono>{run.output}</Mono> : <Markdown>{run.output}</Markdown>}
        </Section>
      )}

      <Section title='Activity log'>
        <LogList logs={agentLogs} empty='Nothing logged for this agent in the current run.' />
      </Section>

      {profile && (
        <Accordion disableGutters elevation={0} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: '10px !important', '&:before': { display: 'none' } }}>
          <AccordionSummary expandIcon={<ExpandMoreRoundedIcon />}>
            <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
              Role, directives and tools
            </Typography>
          </AccordionSummary>
          <AccordionDetails>
            <Typography variant='body2' color='text.secondary' sx={{ mb: 1.5 }}>
              {profile.description}
            </Typography>
            <Typography variant='caption' sx={{ fontWeight: 700 }}>
              System directive
            </Typography>
            <Mono maxHeight={160}>{profile.systemDirective}</Mono>
            <Typography variant='caption' sx={{ fontWeight: 700, display: 'block', mt: 1.5 }}>
              Capabilities
            </Typography>
            <Box component='ul' sx={{ pl: 2.5, m: 0 }}>
              {profile.capabilities.map((c) => (
                <Typography component='li' variant='body2' key={c} color='text.secondary'>
                  {c}
                </Typography>
              ))}
            </Box>
            <Typography variant='caption' sx={{ fontWeight: 700, display: 'block', mt: 1.5 }}>
              Assigned tools
            </Typography>
            <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mt: 0.5 }}>
              {profile.assignedTools.map((t) => (
                <Chip key={t} label={t} size='small' sx={{ fontFamily: 'monospace', fontSize: '0.68rem' }} />
              ))}
            </Box>
            {profile.persona && (
              <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mt: 1.5 }}>
                Persona: {profile.persona}
              </Typography>
            )}
          </AccordionDetails>
        </Accordion>
      )}
    </>
  );
};

/**
 * One drawer for "what is this step/agent doing right now". Any screen opens it through the
 * pipeline store, so the Board, Studio and Roster all show the same live state.
 */
export const InspectorDrawer: React.FC = () => {
  const inspector = useAgentPipelineStore((s) => s.inspector);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);

  return (
    <Drawer
      anchor='right'
      open={Boolean(inspector)}
      onClose={() => openInspector(null)}
      slotProps={{ paper: { sx: { width: { xs: '100%', sm: 520 }, p: 3, backgroundColor: '#0b1220', backgroundImage: 'none' } } }}
    >
      {inspector?.kind === 'step' && <StepView key={`step-${inspector.id}`} id={inspector.id} />}
      {inspector?.kind === 'agent' && <AgentView key={`agent-${inspector.id}`} id={inspector.id} />}
    </Drawer>
  );
};
