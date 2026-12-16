import React from 'react';
import {
  Box,
  Typography,
  Paper,
  Stack,
  IconButton,
  Chip,
  TextField,
  Switch,
  FormControlLabel,
  Tooltip,
  Card,
  CardContent,
} from '@mui/material';
import ArrowUpwardRoundedIcon from '@mui/icons-material/ArrowUpwardRounded';
import ArrowDownwardRoundedIcon from '@mui/icons-material/ArrowDownwardRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import OpenInBrowserRoundedIcon from '@mui/icons-material/OpenInBrowserRounded';
import MouseRoundedIcon from '@mui/icons-material/MouseRounded';
import KeyboardRoundedIcon from '@mui/icons-material/KeyboardRounded';
import TextFieldsRoundedIcon from '@mui/icons-material/TextFieldsRounded';
import HourglassEmptyRoundedIcon from '@mui/icons-material/HourglassEmptyRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import type { RecordedStep } from '../../../core/teaching/types.js';

interface StepEditorProps {
  steps: RecordedStep[];
  onUpdateStep: (index: number, updated: RecordedStep) => void;
  onDeleteStep: (index: number) => void;
  onMoveStep: (index: number, direction: 'up' | 'down') => void;
  onDuplicateStep: (index: number) => void;
}

export const StepEditor: React.FC<StepEditorProps> = ({
  steps,
  onUpdateStep,
  onDeleteStep,
  onMoveStep,
  onDuplicateStep,
}) => {
  const getActionIcon = (type: string) => {
    switch (type) {
      case 'navigate':
        return <OpenInBrowserRoundedIcon sx={{ fontSize: 18, color: '#38BDF8' }} />;
      case 'click':
        return <MouseRoundedIcon sx={{ fontSize: 18, color: '#F43F5E' }} />;
      case 'type':
        return <KeyboardRoundedIcon sx={{ fontSize: 18, color: '#10B981' }} />;
      case 'extract':
        return <TextFieldsRoundedIcon sx={{ fontSize: 18, color: '#A855F7' }} />;
      case 'wait':
        return <HourglassEmptyRoundedIcon sx={{ fontSize: 18, color: '#F59E0B' }} />;
      default:
        return <TuneRoundedIcon sx={{ fontSize: 18, color: '#818CF8' }} />;
    }
  };

  if (steps.length === 0) {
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
          No steps recorded yet.
        </Typography>
        <Typography variant="caption" sx={{ color: '#64748B' }}>
          Describe a task with AI above, pick a template, or record actions with the browser recorder.
        </Typography>
      </Paper>
    );
  }

  return (
    <Stack spacing={1.5}>
      {steps.map((step, idx) => (
        <Card
          key={step.id || idx}
          elevation={0}
          sx={{
            borderRadius: 2,
            backgroundColor: 'rgba(15, 23, 42, 0.75)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
            transition: 'all 0.2s ease',
            '&:hover': {
              borderColor: 'rgba(99, 102, 241, 0.4)',
              boxShadow: '0 4px 16px rgba(0, 0, 0, 0.25)',
            },
          }}
        >
          <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
            <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 2 }}>
              {/* Left: Step Number, Icon, and Type */}
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 140 }}>
                <Box
                  sx={{
                    width: 26,
                    height: 26,
                    borderRadius: '50%',
                    backgroundColor: 'rgba(99, 102, 241, 0.2)',
                    color: '#818cf8',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '0.8rem',
                    fontWeight: 700,
                  }}
                >
                  {idx + 1}
                </Box>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                  {getActionIcon(step.type)}
                  <Typography variant="subtitle2" sx={{ fontWeight: 700, textTransform: 'uppercase', fontSize: '0.75rem', letterSpacing: '0.05em' }}>
                    {step.type}
                  </Typography>
                </Box>
              </Box>

              {/* Middle: Editable Details */}
              <Box sx={{ flexGrow: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
                <TextField
                  fullWidth
                  size="small"
                  variant="standard"
                  value={step.description || ''}
                  onChange={(e) => onUpdateStep(idx, { ...step, description: e.target.value })}
                  placeholder="Step description..."
                  sx={{
                    '& .MuiInputBase-input': {
                      fontSize: '0.9rem',
                      fontWeight: 600,
                      color: '#F8FAFC',
                    },
                  }}
                />

                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, alignItems: 'center' }}>
                  {step.target?.selector && (
                    <Chip
                      size="small"
                      label={`selector: ${step.target.selector}`}
                      sx={{
                        backgroundColor: 'rgba(30, 41, 59, 0.8)',
                        color: '#94A3B8',
                        fontFamily: 'monospace',
                        fontSize: '0.75rem',
                        height: 22,
                      }}
                    />
                  )}

                  {step.url && (
                    <Chip
                      size="small"
                      label={`url: ${step.url}`}
                      sx={{
                        backgroundColor: 'rgba(56, 189, 248, 0.1)',
                        color: '#38BDF8',
                        fontSize: '0.75rem',
                        height: 22,
                      }}
                    />
                  )}

                  {step.value && (
                    <Chip
                      size="small"
                      label={`value: "${step.value}"`}
                      sx={{
                        backgroundColor: 'rgba(16, 185, 129, 0.1)',
                        color: '#34D399',
                        fontSize: '0.75rem',
                        height: 22,
                      }}
                    />
                  )}

                  {/* Parameterization Toggle */}
                  <FormControlLabel
                    control={
                      <Switch
                        size="small"
                        checked={Boolean(step.parameterized)}
                        onChange={(e) =>
                          onUpdateStep(idx, {
                            ...step,
                            parameterized: e.target.checked,
                            parameterName: e.target.checked ? (step.parameterName || `param_${idx + 1}`) : undefined,
                          })
                        }
                      />
                    }
                    label={
                      <Typography variant="caption" sx={{ color: step.parameterized ? '#818CF8' : '#64748B', fontWeight: 600 }}>
                        {step.parameterized ? `Variable: {{ ${step.parameterName} }}` : 'Parameterize'}
                      </Typography>
                    }
                    sx={{ m: 0 }}
                  />

                  {step.parameterized && (
                    <TextField
                      size="small"
                      placeholder="Variable name"
                      value={step.parameterName || ''}
                      onChange={(e) => onUpdateStep(idx, { ...step, parameterName: e.target.value })}
                      sx={{
                        width: 140,
                        '& .MuiInputBase-input': {
                          fontSize: '0.75rem',
                          p: '4px 8px',
                          color: '#A5B4FC',
                          fontFamily: 'monospace',
                        },
                      }}
                    />
                  )}
                </Box>
              </Box>

              {/* Right: Actions (Move, Duplicate, Delete) */}
              <Stack direction="row" spacing={0.5} alignItems="center">
                <Tooltip title="Move Up">
                  <span>
                    <IconButton
                      size="small"
                      disabled={idx === 0}
                      onClick={() => onMoveStep(idx, 'up')}
                      sx={{ color: '#94A3B8' }}
                    >
                      <ArrowUpwardRoundedIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>

                <Tooltip title="Move Down">
                  <span>
                    <IconButton
                      size="small"
                      disabled={idx === steps.length - 1}
                      onClick={() => onMoveStep(idx, 'down')}
                      sx={{ color: '#94A3B8' }}
                    >
                      <ArrowDownwardRoundedIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>

                <Tooltip title="Duplicate Step">
                  <IconButton
                    size="small"
                    onClick={() => onDuplicateStep(idx)}
                    sx={{ color: '#94A3B8' }}
                  >
                    <ContentCopyRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>

                <Tooltip title="Delete Step">
                  <IconButton
                    size="small"
                    onClick={() => onDeleteStep(idx)}
                    sx={{ color: '#EF4444' }}
                  >
                    <DeleteOutlineRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              </Stack>
            </Box>
          </CardContent>
        </Card>
      ))}
    </Stack>
  );
};
