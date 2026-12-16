import React, { useState, useEffect } from 'react';
import {
  Box,
  Typography,
  TextField,
  Button,
  Paper,
  Stack,
  Chip,
  IconButton,
  Tooltip,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
} from '@mui/material';
import FiberManualRecordRoundedIcon from '@mui/icons-material/FiberManualRecordRounded';
import PauseRoundedIcon from '@mui/icons-material/PauseRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import StopRoundedIcon from '@mui/icons-material/StopRounded';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import OpenInBrowserRoundedIcon from '@mui/icons-material/OpenInBrowserRounded';
import MouseRoundedIcon from '@mui/icons-material/MouseRounded';
import KeyboardRoundedIcon from '@mui/icons-material/KeyboardRounded';
import TextFieldsRoundedIcon from '@mui/icons-material/TextFieldsRounded';
import HourglassEmptyRoundedIcon from '@mui/icons-material/HourglassEmptyRounded';
import type { RecordedStep, RecordingSession, TeachingActionType } from '../../../core/teaching/types.js';

interface StepRecorderProps {
  onSessionFinished: (session: RecordingSession) => void;
  onStepAdded: (step: RecordedStep) => void;
}

export const StepRecorder: React.FC<StepRecorderProps> = ({ onSessionFinished, onStepAdded }) => {
  const [session, setSession] = useState<RecordingSession | null>(null);
  const [targetUrl, setTargetUrl] = useState('https://example.com');
  const [taskName, setTaskName] = useState('My Web Macro');
  const [loading, setLoading] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // Manual Step Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [stepType, setStepType] = useState<TeachingActionType>('click');
  const [stepSelector, setStepSelector] = useState('');
  const [stepValue, setStepValue] = useState('');
  const [stepDesc, setStepDesc] = useState('');

  // Live timer
  useEffect(() => {
    let timer: NodeJS.Timeout | undefined;
    if (session?.status === 'recording') {
      timer = setInterval(() => {
        setElapsedSeconds((prev) => prev + 1);
      }, 1000);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [session?.status]);

  const handleStartRecording = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/teaching/record/start', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({
          name: taskName,
          url: targetUrl.trim() || undefined,
        }),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const newSession: RecordingSession = await res.json();
      setSession(newSession);
      setElapsedSeconds(0);
      if (newSession.steps.length > 0) {
        onStepAdded(newSession.steps[0]);
      }
    } catch (err) {
      console.error('Failed to start recording:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleTogglePause = async () => {
    if (!session) return;
    const isPaused = session.status === 'paused';
    const endpoint = isPaused ? 'resume' : 'pause';

    setSession((prev) => (prev ? { ...prev, status: isPaused ? 'recording' : 'paused' } : null));
  };

  const handleStopRecording = async () => {
    if (!session) return;
    setLoading(true);
    try {
      const res = await fetch('/api/teaching/record/stop', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({ sessionId: session.id }),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const stopped: RecordingSession = await res.json();
      setSession(stopped);
      onSessionFinished(stopped);
    } catch (err) {
      console.error('Failed to stop recording:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleAddManualStep = async () => {
    if (!session) return;
    setLoading(true);
    try {
      const stepPayload: Partial<RecordedStep> = {
        type: stepType,
        target: stepSelector ? { selector: stepSelector } : undefined,
        value: stepValue || undefined,
        url: stepType === 'navigate' ? stepValue : undefined,
        description: stepDesc || `${stepType} action on ${stepSelector || stepValue}`,
        timestamp: Date.now(),
      };

      const res = await fetch(`/api/teaching/record/${session.id}/step`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({ step: stepPayload }),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const recorded: RecordedStep = await res.json();
      setSession((prev) => (prev ? { ...prev, steps: [...prev.steps, recorded] } : null));
      onStepAdded(recorded);

      // Reset modal
      setStepSelector('');
      setStepValue('');
      setStepDesc('');
      setModalOpen(false);
    } catch (err) {
      console.error('Failed to record step:', err);
    } finally {
      setLoading(false);
    }
  };

  const formatTime = (secs: number) => {
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return `${mins.toString().padStart(2, '0')}:${rem.toString().padStart(2, '0')}`;
  };

  return (
    <Paper
      elevation={0}
      sx={{
        p: 3,
        borderRadius: 3,
        backgroundColor: 'rgba(17, 24, 39, 0.75)',
        backdropFilter: 'blur(16px)',
        border: '1px solid rgba(255, 255, 255, 0.08)',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.3)',
      }}
    >
      {!session || session.status === 'stopped' ? (
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mb: 2 }}>
            <Box
              sx={{
                p: 1,
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #EF4444 0%, #F59E0B 100%)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <FiberManualRecordRoundedIcon sx={{ color: '#fff', fontSize: 20 }} />
            </Box>
            <Box>
              <Typography variant="h6" sx={{ fontWeight: 700, color: '#F8FAFC' }}>
                Live Action Recorder
              </Typography>
              <Typography variant="caption" sx={{ color: '#94A3B8' }}>
                Open a target web page in Chromium, perform steps naturally, and capture clean automation macros
              </Typography>
            </Box>
          </Box>

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ mb: 2 }}>
            <TextField
              label="Macro Name"
              size="small"
              value={taskName}
              onChange={(e) => setTaskName(e.target.value)}
              sx={{ flex: 1 }}
            />
            <TextField
              label="Initial URL"
              size="small"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://example.com"
              sx={{ flex: 2 }}
            />
          </Stack>

          <Button
            variant="contained"
            color="error"
            disabled={loading}
            onClick={handleStartRecording}
            startIcon={<FiberManualRecordRoundedIcon />}
            sx={{
              background: 'linear-gradient(135deg, #DC2626 0%, #B91C1C 100%)',
              fontWeight: 700,
              textTransform: 'none',
              borderRadius: 2,
              px: 3,
              boxShadow: '0 4px 14px rgba(220, 38, 38, 0.4)',
            }}
          >
            Start Recording Session
          </Button>
        </Box>
      ) : (
        <Box>
          {/* Active Recording Bar */}
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 2,
              p: 2,
              borderRadius: 2,
              backgroundColor: 'rgba(3, 7, 18, 0.6)',
              border: '1px solid rgba(239, 68, 68, 0.3)',
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  px: 1.5,
                  py: 0.5,
                  borderRadius: '20px',
                  backgroundColor: session.status === 'recording' ? 'rgba(239, 68, 68, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                  border: `1px solid ${session.status === 'recording' ? 'rgba(239, 68, 68, 0.4)' : 'rgba(245, 158, 11, 0.4)'}`,
                }}
              >
                <FiberManualRecordRoundedIcon
                  sx={{
                    fontSize: 14,
                    color: session.status === 'recording' ? '#EF4444' : '#F59E0B',
                    animation: session.status === 'recording' ? 'pulse 1.5s infinite' : 'none',
                    '@keyframes pulse': {
                      '0%': { opacity: 1 },
                      '50%': { opacity: 0.3 },
                      '100%': { opacity: 1 },
                    },
                  }}
                />
                <Typography variant="caption" sx={{ fontWeight: 700, color: session.status === 'recording' ? '#FCA5A5' : '#FCD34D' }}>
                  {session.status.toUpperCase()} ({formatTime(elapsedSeconds)})
                </Typography>
              </Box>

              <Typography variant="body2" sx={{ fontWeight: 600, color: '#F8FAFC' }}>
                {session.name}
              </Typography>
              <Chip label={`${session.steps.length} steps`} size="small" />
            </Box>

            <Stack direction="row" spacing={1} alignItems="center">
              <Tooltip title={session.status === 'recording' ? 'Pause Recording' : 'Resume Recording'}>
                <IconButton onClick={handleTogglePause} size="small" sx={{ color: '#F59E0B' }}>
                  {session.status === 'recording' ? <PauseRoundedIcon /> : <PlayArrowRoundedIcon />}
                </IconButton>
              </Tooltip>

              <Button
                variant="outlined"
                size="small"
                startIcon={<AddRoundedIcon />}
                onClick={() => setModalOpen(true)}
                sx={{ borderRadius: 2, textTransform: 'none', borderColor: 'rgba(255,255,255,0.2)' }}
              >
                Add Step
              </Button>

              <Button
                variant="contained"
                color="success"
                size="small"
                startIcon={<StopRoundedIcon />}
                onClick={handleStopRecording}
                sx={{
                  background: 'linear-gradient(135deg, #10B981 0%, #059669 100%)',
                  fontWeight: 700,
                  textTransform: 'none',
                  borderRadius: 2,
                }}
              >
                Finish & Compile
              </Button>
            </Stack>
          </Box>
        </Box>
      )}

      {/* Manual Step Addition Dialog */}
      <Dialog
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        maxWidth="sm"
        fullWidth
        slotProps={{
          paper: {
            sx: {
              backgroundColor: '#0F172A',
              color: '#F8FAFC',
              borderRadius: 3,
              border: '1px solid rgba(255, 255, 255, 0.1)',
            },
          },
        }}
      >
        <DialogTitle sx={{ fontWeight: 700 }}>Record Action Step</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          <FormControl fullWidth size="small">
            <InputLabel>Action Type</InputLabel>
            <Select
              value={stepType}
              label="Action Type"
              onChange={(e) => setStepType(e.target.value as TeachingActionType)}
            >
              <MenuItem value="click"><MouseRoundedIcon sx={{ fontSize: 18, mr: 1 }} /> Click Element</MenuItem>
              <MenuItem value="type"><KeyboardRoundedIcon sx={{ fontSize: 18, mr: 1 }} /> Type Text</MenuItem>
              <MenuItem value="navigate"><OpenInBrowserRoundedIcon sx={{ fontSize: 18, mr: 1 }} /> Navigate URL</MenuItem>
              <MenuItem value="extract"><TextFieldsRoundedIcon sx={{ fontSize: 18, mr: 1 }} /> Extract Text</MenuItem>
              <MenuItem value="wait"><HourglassEmptyRoundedIcon sx={{ fontSize: 18, mr: 1 }} /> Wait / Delay</MenuItem>
            </Select>
          </FormControl>

          {stepType !== 'wait' && stepType !== 'navigate' && (
            <TextField
              label="CSS or Text Selector"
              size="small"
              placeholder='e.g. button#submit or text="Confirm"'
              value={stepSelector}
              onChange={(e) => setStepSelector(e.target.value)}
              fullWidth
            />
          )}

          {(stepType === 'type' || stepType === 'navigate' || stepType === 'wait') && (
            <TextField
              label={stepType === 'navigate' ? 'URL' : stepType === 'wait' ? 'Delay (ms)' : 'Text Value'}
              size="small"
              placeholder={stepType === 'navigate' ? 'https://example.com' : stepType === 'wait' ? '2000' : 'Input value to enter'}
              value={stepValue}
              onChange={(e) => setStepValue(e.target.value)}
              fullWidth
            />
          )}

          <TextField
            label="Step Description (Optional)"
            size="small"
            placeholder="e.g. Click submit order button"
            value={stepDesc}
            onChange={(e) => setStepDesc(e.target.value)}
            fullWidth
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setModalOpen(false)} sx={{ color: '#94A3B8' }}>Cancel</Button>
          <Button variant="contained" onClick={handleAddManualStep}>Add Step</Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
};
