import React, { useState, useEffect } from 'react';
import {
  Box,
  Typography,
  Tabs,
  Tab,
  Paper,
  Grid,
  Card,
  CardContent,
  CardActions,
  Button,
  Chip,
  Stack,
  Divider,
} from '@mui/material';
import AutoFixHighRoundedIcon from '@mui/icons-material/AutoFixHighRounded';
import FiberManualRecordRoundedIcon from '@mui/icons-material/FiberManualRecordRounded';
import LibraryBooksRoundedIcon from '@mui/icons-material/LibraryBooksRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import SchoolRoundedIcon from '@mui/icons-material/SchoolRounded';
import { NLInstructionBox } from '../components/teaching/NLInstructionBox.js';
import { StepRecorder } from '../components/teaching/StepRecorder.js';
import { StepEditor } from '../components/teaching/StepEditor.js';
import { WorkflowPreview } from '../components/teaching/WorkflowPreview.js';
import type {
  RecordedStep,
  RecordingSession,
  CompiledWorkflow,
  TaskTemplate,
  NlParseResult,
} from '../../core/teaching/types.js';

export const TeachScreen: React.FC = () => {
  const [activeTab, setActiveTab] = useState(0);
  const [taskName, setTaskName] = useState('Taught Routine');
  const [taskDesc, setTaskDesc] = useState('');
  const [steps, setSteps] = useState<RecordedStep[]>([]);
  const [templates, setTemplates] = useState<TaskTemplate[]>([]);
  const [compiledWorkflow, setCompiledWorkflow] = useState<CompiledWorkflow | null>(null);

  // Load templates on mount
  useEffect(() => {
    fetch('/api/teaching/templates', { headers: { 'x-pipeline-client': 'ui' } })
      .then((res) => res.json())
      .then((data) => {
        if (data.templates) setTemplates(data.templates);
      })
      .catch((err) => console.error('Failed to load templates:', err));
  }, []);

  // Re-compile whenever steps or task metadata change
  useEffect(() => {
    if (steps.length === 0) {
      setCompiledWorkflow(null);
      return;
    }

    const timer = setTimeout(() => {
      fetch('/api/teaching/compile', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          name: taskName,
          description: taskDesc,
          steps,
          options: { autoParameterize: false },
        }),
      })
        .then((res) => res.json())
        .then((compiled) => setCompiledWorkflow(compiled))
        .catch((err) => console.error('Failed to compile workflow:', err));
    }, 200);

    return () => clearTimeout(timer);
  }, [steps, taskName, taskDesc]);

  // Handlers for NL Parser result
  const handleWorkflowParsed = (result: NlParseResult) => {
    setTaskName(result.title);
    setTaskDesc(result.description);
    setSteps(result.steps);
  };

  // Handlers for Template selection
  const handleSelectTemplate = (template: TaskTemplate) => {
    setTaskName(template.title);
    setTaskDesc(template.description);
    setSteps([...template.defaultSteps]);
  };

  // Step editing handlers
  const handleUpdateStep = (index: number, updated: RecordedStep) => {
    setSteps((prev) => {
      const copy = [...prev];
      copy[index] = updated;
      return copy;
    });
  };

  const handleDeleteStep = (index: number) => {
    setSteps((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleMoveStep = (index: number, direction: 'up' | 'down') => {
    setSteps((prev) => {
      const targetIdx = direction === 'up' ? index - 1 : index + 1;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const copy = [...prev];
      const temp = copy[index];
      copy[index] = copy[targetIdx];
      copy[targetIdx] = temp;
      return copy;
    });
  };

  const handleDuplicateStep = (index: number) => {
    setSteps((prev) => {
      const copy = [...prev];
      const orig = copy[index];
      const cloned: RecordedStep = {
        ...orig,
        id: `step_${prev.length + 1}`,
        timestamp: Date.now(),
      };
      copy.splice(index + 1, 0, cloned);
      return copy;
    });
  };

  // Deployment to Task Board
  const handleDeployToBoard = async (workflow: CompiledWorkflow) => {
    const res = await fetch('/api/board/tasks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pipeline-client': 'ui',
      },
      body: JSON.stringify({
        title: workflow.name,
        description: workflow.description || `Compiled routine with ${workflow.steps.length} steps`,
        raw: {
          kind: 'macro',
          yaml: workflow.yaml,
          schedule: workflow.schedule,
        },
      }),
    });

    if (!res.ok) {
      throw new Error(`Server returned HTTP ${res.status}`);
    }
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 3, pb: 6 }}>
      {/* Screen Header */}
      <Paper
        elevation={0}
        sx={{
          p: 3,
          borderRadius: 3,
          background: 'linear-gradient(135deg, rgba(30, 41, 59, 0.7) 0%, rgba(15, 23, 42, 0.8) 100%)',
          backdropFilter: 'blur(20px)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          boxShadow: '0 8px 32px rgba(0, 0, 0, 0.3)',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 2,
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <Box
            sx={{
              width: 48,
              height: 48,
              borderRadius: '14px',
              background: 'linear-gradient(135deg, #6366F1 0%, #EC4899 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 4px 18px rgba(99, 102, 241, 0.45)',
            }}
          >
            <SchoolRoundedIcon sx={{ color: '#FFFFFF', fontSize: 28 }} />
          </Box>
          <Box>
            <Typography variant="h5" sx={{ fontWeight: 800, color: '#F8FAFC', letterSpacing: '-0.02em' }}>
              Visual Teaching & Macro Compiler
            </Typography>
            <Typography variant="body2" sx={{ color: '#94A3B8' }}>
              Teach the system new tasks through natural language, interactive templates, or live browser demonstrations.
            </Typography>
          </Box>
        </Box>

        <Chip
          label="No-Code Synthesis Active"
          color="primary"
          variant="outlined"
          sx={{ fontWeight: 700, borderRadius: 2 }}
        />
      </Paper>

      {/* Mode Selection Tabs */}
      <Paper
        elevation={0}
        sx={{
          borderRadius: 2,
          backgroundColor: 'rgba(15, 23, 42, 0.6)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          p: 0.5,
        }}
      >
        <Tabs
          value={activeTab}
          onChange={(_, val) => setActiveTab(val)}
          textColor="inherit"
          indicatorColor="primary"
          variant="fullWidth"
          sx={{
            minHeight: 48,
            '& .MuiTab-root': {
              minHeight: 48,
              textTransform: 'none',
              fontWeight: 700,
              fontSize: '0.9rem',
              borderRadius: 1.5,
            },
          }}
        >
          <Tab
            icon={<AutoFixHighRoundedIcon sx={{ fontSize: 18 }} />}
            iconPosition="start"
            label="Prompt with AI"
          />
          <Tab
            icon={<LibraryBooksRoundedIcon sx={{ fontSize: 18 }} />}
            iconPosition="start"
            label="Task Templates"
          />
          <Tab
            icon={<FiberManualRecordRoundedIcon sx={{ fontSize: 18, color: '#EF4444' }} />}
            iconPosition="start"
            label="Record Browser Actions"
          />
        </Tabs>
      </Paper>

      {/* Tab Panels */}
      {activeTab === 0 && (
        <NLInstructionBox onWorkflowParsed={handleWorkflowParsed} />
      )}

      {activeTab === 1 && (
        <Grid container spacing={2}>
          {templates.map((tmpl) => (
            <Grid size={{ xs: 12, sm: 6, md: 4 }} key={tmpl.id}>
              <Card
                elevation={0}
                sx={{
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  borderRadius: 3,
                  backgroundColor: 'rgba(17, 24, 39, 0.75)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  transition: 'all 0.2s ease',
                  '&:hover': {
                    borderColor: 'rgba(99, 102, 241, 0.5)',
                    transform: 'translateY(-2px)',
                    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
                  },
                }}
              >
                <CardContent sx={{ flexGrow: 1, p: 2.5 }}>
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1.5 }}>
                    <Chip
                      label={tmpl.category.toUpperCase()}
                      size="small"
                      sx={{
                        backgroundColor: 'rgba(99, 102, 241, 0.15)',
                        color: '#A5B4FC',
                        fontWeight: 700,
                        fontSize: '0.7rem',
                        height: 22,
                      }}
                    />
                    <Typography variant="caption" sx={{ color: '#64748B' }}>
                      {tmpl.defaultSteps.length} steps
                    </Typography>
                  </Box>

                  <Typography variant="subtitle1" sx={{ fontWeight: 700, color: '#F8FAFC', mb: 1 }}>
                    {tmpl.title}
                  </Typography>

                  <Typography variant="body2" sx={{ color: '#94A3B8', fontSize: '0.85rem', lineHeight: 1.5 }}>
                    {tmpl.description}
                  </Typography>
                </CardContent>

                <Divider sx={{ borderColor: 'rgba(255, 255, 255, 0.06)' }} />

                <CardActions sx={{ p: 2, justifyContent: 'space-between' }}>
                  <Stack direction="row" spacing={0.5}>
                    {tmpl.tags.slice(0, 2).map((t) => (
                      <Chip key={t} label={`#${t}`} size="small" sx={{ fontSize: '0.7rem', height: 20 }} />
                    ))}
                  </Stack>
                  <Button
                    size="small"
                    variant="contained"
                    startIcon={<PlayArrowRoundedIcon />}
                    onClick={() => handleSelectTemplate(tmpl)}
                    sx={{
                      background: 'linear-gradient(135deg, #4F46E5 0%, #7C3AED 100%)',
                      textTransform: 'none',
                      fontWeight: 700,
                      borderRadius: 1.5,
                    }}
                  >
                    Use Template
                  </Button>
                </CardActions>
              </Card>
            </Grid>
          ))}
        </Grid>
      )}

      {activeTab === 2 && (
        <StepRecorder
          onSessionFinished={(sess) => setSteps(sess.steps)}
          onStepAdded={(st) => setSteps((prev) => [...prev, st])}
        />
      )}

      {/* Step Sequence Editor */}
      <Box sx={{ mt: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1.5 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, color: '#F8FAFC' }}>
            Action Sequence ({steps.length} {steps.length === 1 ? 'Step' : 'Steps'})
          </Typography>
          {steps.length > 0 && (
            <Button
              size="small"
              color="error"
              onClick={() => setSteps([])}
              sx={{ textTransform: 'none', fontSize: '0.8rem' }}
            >
              Clear Steps
            </Button>
          )}
        </Box>

        <StepEditor
          steps={steps}
          onUpdateStep={handleUpdateStep}
          onDeleteStep={handleDeleteStep}
          onMoveStep={handleMoveStep}
          onDuplicateStep={handleDuplicateStep}
        />
      </Box>

      {/* Generated Workflow & YAML Preview */}
      {compiledWorkflow && (
        <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, color: '#F8FAFC', mb: 1.5 }}>
            Synthesized Pipeline Specification
          </Typography>
          <WorkflowPreview
            workflow={compiledWorkflow}
            onDeployToBoard={handleDeployToBoard}
          />
        </Box>
      )}
    </Box>
  );
};

export default TeachScreen;
