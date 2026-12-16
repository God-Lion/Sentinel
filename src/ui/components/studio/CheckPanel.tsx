import React from 'react';
import { Alert, AlertTitle, Box, Chip, CircularProgress, Typography } from '@mui/material';
import { dirtyPaths, useProfileEditorStore } from '../../hooks/useProfileEditorStore.js';
import { tidyProfileError } from '../../hooks/useProfileStore.js';

/** What the last check of the profile found: what it is made of when it builds, or what is wrong when it does not. */
export const CheckPanel: React.FC = () => {
  const validation = useProfileEditorStore((s) => s.validation);
  const checking = useProfileEditorStore((s) => s.status === 'checking');
  const unsaved = useProfileEditorStore((s) => dirtyPaths(s).length);

  if (checking) {
    return (
      <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center' }} role='status'>
        <CircularProgress size={18} />
        <Typography variant='body2'>Checking the profile{unsaved > 0 ? ` with your ${unsaved} unsaved change${unsaved === 1 ? '' : 's'}` : ''}...</Typography>
      </Box>
    );
  }
  if (!validation) {
    return (
      <Typography variant='body2' color='text.secondary'>
        {unsaved > 0 ? `${unsaved} unsaved change${unsaved === 1 ? '' : 's'}. Check builds the profile with them, without saving.` : 'Check builds the profile the way the server would and says what is wrong.'}
      </Typography>
    );
  }
  if (!validation.ok) {
    return (
      <Alert severity='error' role='alert'>
        <AlertTitle>This profile does not build</AlertTitle>
        {validation.errors.map((message) => tidyProfileError(message)).map((message) => (
          <Typography key={message} variant='body2' sx={{ fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.8rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {message}
          </Typography>
        ))}
      </Alert>
    );
  }
  const { summary } = validation;
  return (
    <Alert severity='success' role='status'>
      <AlertTitle>Builds{unsaved > 0 ? ` with your ${unsaved} unsaved change${unsaved === 1 ? '' : 's'}` : ''}</AlertTitle>
      <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', alignItems: 'center' }}>
        <Chip size='small' label={`${summary.agents.length} agents`} />
        {summary.workflows.map((w) => (
          <Chip key={w.id} size='small' variant='outlined' label={`${w.id}: ${w.stages.length} stages`} />
        ))}
        <Chip size='small' variant='outlined' label={`${summary.nodes.length} nodes`} />
        <Chip size='small' variant='outlined' label={`${summary.presets} presets`} />
      </Box>
    </Alert>
  );
};
