import React, { useState } from 'react';
import {
  Box,
  Typography,
  Paper,
  Tabs,
  Tab,
  Button,
  Chip,
  Stack,
  Alert,
  Snackbar,
} from '@mui/material';
import CodeRoundedIcon from '@mui/icons-material/CodeRounded';
import AccountTreeRoundedIcon from '@mui/icons-material/AccountTreeRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import ScheduleRoundedIcon from '@mui/icons-material/ScheduleRounded';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import type { CompiledWorkflow } from '../../../core/teaching/types.js';

interface WorkflowPreviewProps {
  workflow: CompiledWorkflow | null;
  onDeployToBoard?: (workflow: CompiledWorkflow) => Promise<void>;
}

export const WorkflowPreview: React.FC<WorkflowPreviewProps> = ({ workflow, onDeployToBoard }) => {
  const [tab, setTab] = useState(0);
  const [copied, setCopied] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  if (!workflow) {
    return (
      <Paper
        elevation={0}
        sx={{
          p: 4,
          textAlign: 'center',
          borderRadius: 3,
          backgroundColor: 'rgba(17, 24, 39, 0.4)',
          border: '1px dashed rgba(255, 255, 255, 0.15)',
        }}
      >
        <Typography variant="body1" sx={{ color: '#94A3B8', fontWeight: 600 }}>
          No workflow compiled yet.
        </Typography>
        <Typography variant="caption" sx={{ color: '#64748B' }}>
          Record actions or parse a prompt to generate your executable YAML pipeline.
        </Typography>
      </Paper>
    );
  }

  const handleCopyYaml = () => {
    navigator.clipboard.writeText(workflow.yaml);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const handleDownloadYaml = () => {
    const blob = new Blob([workflow.yaml], { type: 'text/yaml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${workflow.name || 'pipeline'}.yaml`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDeploy = async () => {
    if (!onDeployToBoard) return;
    setDeploying(true);
    try {
      await onDeployToBoard(workflow);
      setFeedback('Macro successfully deployed to Task Board!');
    } catch (err: any) {
      setFeedback(`Deployment failed: ${err?.message || err}`);
    } finally {
      setDeploying(false);
    }
  };

  return (
    <Paper
      elevation={0}
      sx={{
        borderRadius: 3,
        backgroundColor: 'rgba(17, 24, 39, 0.85)',
        backdropFilter: 'blur(16px)',
        border: '1px solid rgba(255, 255, 255, 0.08)',
        overflow: 'hidden',
      }}
    >
      {/* Header bar */}
      <Box
        sx={{
          px: 3,
          py: 2,
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 2,
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <Typography variant="h6" sx={{ fontWeight: 700, color: '#F8FAFC' }}>
            {workflow.name}
          </Typography>
          <Chip label={`v${workflow.schemaVersion}`} size="small" sx={{ height: 22, fontSize: '0.7rem' }} />
          {workflow.schedule && (
            <Chip
              icon={<ScheduleRoundedIcon sx={{ fontSize: '13px !important' }} />}
              label={workflow.schedule.human || workflow.schedule.cron}
              size="small"
              sx={{ backgroundColor: 'rgba(16, 185, 129, 0.15)', color: '#34D399', fontWeight: 600 }}
            />
          )}
        </Box>

        <Stack direction="row" spacing={1} alignItems="center">
          <Button
            size="small"
            variant="outlined"
            startIcon={copied ? <CheckRoundedIcon /> : <ContentCopyRoundedIcon />}
            onClick={handleCopyYaml}
            sx={{ borderRadius: 2, textTransform: 'none', borderColor: 'rgba(255,255,255,0.2)' }}
          >
            {copied ? 'Copied!' : 'Copy YAML'}
          </Button>

          <Button
            size="small"
            variant="outlined"
            startIcon={<DownloadRoundedIcon />}
            onClick={handleDownloadYaml}
            sx={{ borderRadius: 2, textTransform: 'none', borderColor: 'rgba(255,255,255,0.2)' }}
          >
            Download
          </Button>

          {onDeployToBoard && (
            <Button
              size="small"
              variant="contained"
              disabled={deploying}
              startIcon={<RocketLaunchRoundedIcon />}
              onClick={handleDeploy}
              sx={{
                background: 'linear-gradient(135deg, #6366F1 0%, #A855F7 100%)',
                fontWeight: 700,
                textTransform: 'none',
                borderRadius: 2,
              }}
            >
              {deploying ? 'Deploying...' : 'Deploy to Board'}
            </Button>
          )}
        </Stack>
      </Box>

      {/* View Switcher Tabs */}
      <Box sx={{ borderBottom: '1px solid rgba(255, 255, 255, 0.08)', px: 3 }}>
        <Tabs value={tab} onChange={(_, val) => setTab(val)} textColor="inherit" indicatorColor="primary">
          <Tab icon={<AccountTreeRoundedIcon sx={{ fontSize: 16 }} />} iconPosition="start" label="Visual Pipeline Flow" />
          <Tab icon={<CodeRoundedIcon sx={{ fontSize: 16 }} />} iconPosition="start" label="Pipeline YAML Code" />
        </Tabs>
      </Box>

      {/* Tab 0: Visual Step Chain */}
      {tab === 0 && (
        <Box sx={{ p: 3 }}>
          {workflow.inputs.length > 0 && (
            <Box sx={{ mb: 3 }}>
              <Typography variant="caption" sx={{ fontWeight: 700, color: '#94A3B8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Declared Input Parameters ({workflow.inputs.length})
              </Typography>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 1 }}>
                {workflow.inputs.map((inp) => (
                  <Chip
                    key={inp.name}
                    label={`{{ inputs.${inp.name} }} = "${inp.defaultValue || ''}"`}
                    size="small"
                    sx={{
                      backgroundColor: 'rgba(99, 102, 241, 0.15)',
                      color: '#A5B4FC',
                      fontFamily: 'monospace',
                      fontSize: '0.75rem',
                      border: '1px solid rgba(99, 102, 241, 0.3)',
                    }}
                  />
                ))}
              </Box>
            </Box>
          )}

          <Typography variant="caption" sx={{ fontWeight: 700, color: '#94A3B8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            Pipeline Execution Sequence ({workflow.steps.length} steps)
          </Typography>

          <Box sx={{ mt: 2, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            {workflow.steps.map((st, idx) => (
              <React.Fragment key={st.id}>
                <Paper
                  elevation={0}
                  sx={{
                    p: 2,
                    borderRadius: 2,
                    backgroundColor: 'rgba(3, 7, 18, 0.5)',
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                    <Box
                      sx={{
                        width: 28,
                        height: 28,
                        borderRadius: '50%',
                        backgroundColor: 'rgba(99, 102, 241, 0.2)',
                        color: '#818CF8',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontWeight: 700,
                        fontSize: '0.8rem',
                      }}
                    >
                      {idx + 1}
                    </Box>
                    <Box>
                      <Typography variant="body2" sx={{ fontWeight: 700, color: '#F8FAFC' }}>
                        {st.description || st.name}
                      </Typography>
                      <Typography variant="caption" sx={{ color: '#64748B', fontFamily: 'monospace' }}>
                        tool: {st.tool} (access: {st.access || 'write'})
                      </Typography>
                    </Box>
                  </Box>

                  <Chip
                    label={st.tool}
                    size="small"
                    sx={{ backgroundColor: 'rgba(30, 41, 59, 0.8)', color: '#CBD5E1', fontFamily: 'monospace', fontSize: '0.75rem' }}
                  />
                </Paper>

                {idx < workflow.steps.length - 1 && (
                  <Box sx={{ display: 'flex', justifyContent: 'center' }}>
                    <ArrowForwardRoundedIcon sx={{ transform: 'rotate(90deg)', color: '#64748B', fontSize: 18 }} />
                  </Box>
                )}
              </React.Fragment>
            ))}
          </Box>
        </Box>
      )}

      {/* Tab 1: YAML Code View */}
      {tab === 1 && (
        <Box sx={{ p: 3 }}>
          <Box
            component="pre"
            sx={{
              m: 0,
              p: 2.5,
              borderRadius: 2,
              backgroundColor: '#030712',
              color: '#38BDF8',
              fontFamily: '"Fira Code", "JetBrains Mono", Consolas, monospace',
              fontSize: '0.85rem',
              overflowX: 'auto',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              lineHeight: 1.6,
            }}
          >
            {workflow.yaml}
          </Box>
        </Box>
      )}

      {feedback && (
        <Snackbar open={Boolean(feedback)} autoHideDuration={4000} onClose={() => setFeedback(null)}>
          <Alert severity={feedback.includes('failed') ? 'error' : 'success'} sx={{ borderRadius: 2 }}>
            {feedback}
          </Alert>
        </Snackbar>
      )}
    </Paper>
  );
};
