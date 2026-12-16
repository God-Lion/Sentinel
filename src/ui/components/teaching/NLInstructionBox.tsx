import React, { useState } from 'react';
import {
  Box,
  Typography,
  TextField,
  Button,
  Chip,
  Paper,
  CircularProgress,
  Stack,
  Alert,
} from '@mui/material';
import AutoFixHighRoundedIcon from '@mui/icons-material/AutoFixHighRounded';
import LightbulbRoundedIcon from '@mui/icons-material/LightbulbRounded';
import ScheduleRoundedIcon from '@mui/icons-material/ScheduleRounded';
import BuildRoundedIcon from '@mui/icons-material/BuildRounded';
import type { NlParseResult } from '../../../core/teaching/types.js';

interface NLInstructionBoxProps {
  onWorkflowParsed: (result: NlParseResult) => void;
}

const SAMPLE_PROMPTS = [
  'Every morning at 9am, check my Gmail for invoices, extract amounts, and add them to the Expenses spreadsheet',
  'Navigate to https://news.ycombinator.com every 2 hours, extract top 5 headlines, and save them to a note',
  'Go to https://example.com/pricing every hour and extract the current plan price',
  'Go to https://example.com/feedback, enter user feedback into message, and click submit button',
];

export const NLInstructionBox: React.FC<NLInstructionBoxProps> = ({ onWorkflowParsed }) => {
  const [prompt, setPrompt] = useState('');
  const [loading, setLoading] = useState(false);
  const [lastResult, setLastResult] = useState<NlParseResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSynthesize = async (instructionToUse?: string) => {
    const text = instructionToUse || prompt;
    if (!text.trim()) return;

    setLoading(true);
    setError(null);

    try {
      const res = await fetch('/api/teaching/parse-nl', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-client': 'ui',
        },
        body: JSON.stringify({ instruction: text }),
      });

      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}`);
      }

      const data: NlParseResult = await res.json();
      setLastResult(data);
      onWorkflowParsed(data);
    } catch (err: any) {
      setError(err?.message || 'Failed to synthesize workflow');
    } finally {
      setLoading(false);
    }
  };

  const handleSelectSample = (sample: string) => {
    setPrompt(sample);
    void handleSynthesize(sample);
  };

  return (
    <Paper
      elevation={0}
      sx={{
        p: 3,
        borderRadius: 3,
        backgroundColor: 'rgba(17, 24, 39, 0.75)',
        backdropFilter: 'blur(16px)',
        border: '1px solid rgba(99, 102, 241, 0.25)',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.3)',
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mb: 1.5 }}>
        <Box
          sx={{
            p: 1,
            borderRadius: '10px',
            background: 'linear-gradient(135deg, #6366F1 0%, #A855F7 100%)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: '0 2px 10px rgba(99, 102, 241, 0.4)',
          }}
        >
          <AutoFixHighRoundedIcon sx={{ color: '#fff', fontSize: 20 }} />
        </Box>
        <Box>
          <Typography variant="h6" sx={{ fontWeight: 700, color: '#F8FAFC' }}>
            Teach with Natural Language
          </Typography>
          <Typography variant="caption" sx={{ color: '#94A3B8' }}>
            Describe what task to automate, which sites or SaaS to touch, and how often to run
          </Typography>
        </Box>
      </Box>

      {/* Text Area */}
      <TextField
        fullWidth
        multiline
        minRows={3}
        maxRows={6}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder='e.g. "Every morning at 9am, check my Gmail for invoices, extract amounts, and add them to the Expenses spreadsheet"'
        sx={{
          mb: 2,
          '& .MuiOutlinedInput-root': {
            backgroundColor: 'rgba(3, 7, 18, 0.6)',
            borderRadius: 2,
            border: '1px solid rgba(148, 163, 184, 0.2)',
            color: '#F8FAFC',
            fontFamily: 'inherit',
            fontSize: '0.95rem',
            '&:hover': {
              borderColor: 'primary.light',
            },
            '&.Mui-focused': {
              borderColor: '#818cf8',
              boxShadow: '0 0 0 2px rgba(129, 140, 248, 0.25)',
            },
          },
        }}
      />

      {/* Action and Samples */}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, color: '#94A3B8', mr: 0.5 }}>
            <LightbulbRoundedIcon sx={{ fontSize: 16, color: '#F59E0B' }} />
            <Typography variant="caption" sx={{ fontWeight: 600 }}>Suggestions:</Typography>
          </Box>
          {SAMPLE_PROMPTS.map((sample, idx) => (
            <Chip
              key={idx}
              label={sample.length > 36 ? `${sample.slice(0, 36)}...` : sample}
              size="small"
              onClick={() => handleSelectSample(sample)}
              sx={{
                backgroundColor: 'rgba(30, 41, 59, 0.7)',
                color: '#CBD5E1',
                cursor: 'pointer',
                borderRadius: '8px',
                fontSize: '0.75rem',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                '&:hover': {
                  backgroundColor: 'rgba(99, 102, 241, 0.25)',
                  color: '#FFFFFF',
                  borderColor: '#818cf8',
                },
              }}
            />
          ))}
        </Box>

        <Button
          variant="contained"
          disabled={loading || !prompt.trim()}
          onClick={() => handleSynthesize()}
          startIcon={loading ? <CircularProgress size={18} color="inherit" /> : <AutoFixHighRoundedIcon />}
          sx={{
            background: 'linear-gradient(135deg, #4F46E5 0%, #7C3AED 100%)',
            textTransform: 'none',
            fontWeight: 700,
            borderRadius: 2,
            px: 3,
            py: 1,
            boxShadow: '0 4px 14px rgba(79, 70, 229, 0.4)',
            '&:hover': {
              background: 'linear-gradient(135deg, #4338CA 0%, #6D28D9 100%)',
              boxShadow: '0 6px 20px rgba(79, 70, 229, 0.6)',
            },
          }}
        >
          {loading ? 'Synthesizing...' : 'Synthesize Workflow'}
        </Button>
      </Box>

      {error && (
        <Alert severity="error" sx={{ mt: 2, borderRadius: 2 }}>
          {error}
        </Alert>
      )}

      {/* Synthesis Metadata Feedback */}
      {lastResult && (
        <Box
          sx={{
            mt: 2.5,
            pt: 2,
            borderTop: '1px solid rgba(148, 163, 184, 0.15)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 1.5,
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Typography variant="body2" sx={{ fontWeight: 700, color: '#E2E8F0' }}>
              {lastResult.title}
            </Typography>
            <Chip
              label={`${Math.round(lastResult.confidence * 100)}% Match`}
              size="small"
              color={lastResult.confidence >= 0.8 ? 'success' : 'default'}
              sx={{ height: 22, fontSize: '0.7rem', fontWeight: 700 }}
            />
          </Box>

          <Stack direction="row" spacing={1} alignItems="center">
            {lastResult.schedule && (
              <Chip
                icon={<ScheduleRoundedIcon sx={{ fontSize: '14px !important' }} />}
                label={lastResult.schedule.human || lastResult.schedule.cron}
                size="small"
                sx={{
                  backgroundColor: 'rgba(16, 185, 129, 0.15)',
                  color: '#34D399',
                  border: '1px solid rgba(16, 185, 129, 0.3)',
                  fontWeight: 600,
                }}
              />
            )}
            {lastResult.detectedTools.map((tool) => (
              <Chip
                key={tool}
                icon={<BuildRoundedIcon sx={{ fontSize: '12px !important' }} />}
                label={tool}
                size="small"
                sx={{
                  backgroundColor: 'rgba(99, 102, 241, 0.15)',
                  color: '#A5B4FC',
                  border: '1px solid rgba(99, 102, 241, 0.3)',
                  fontWeight: 600,
                }}
              />
            ))}
          </Stack>
        </Box>
      )}
    </Paper>
  );
};
