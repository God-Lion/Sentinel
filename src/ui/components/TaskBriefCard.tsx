import React from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Typography from '@mui/material/Typography';
import type { TaskBriefListing } from '../../core/board/types.js';
import { BRIEF_DISCLAIMER, ageText, riskLabel } from '../data/briefs.js';

const Heading: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Typography variant='caption' sx={{ display: 'block', fontWeight: 700, color: 'text.secondary', mt: 1.5, mb: 0.25 }}>
    {children}
  </Typography>
);

/**
 * What the local models made of a backlog task while the system was quiet: what it would involve, how risky it looks, and what
 * a person has to settle first. Shown in the task's drawer so the operator can decide, and always said to be unchecked.
 */
export const TaskBriefCard: React.FC<{ brief: TaskBriefListing }> = ({ brief }) => {
  const risk = riskLabel(brief.risk);
  return (
    <Box data-testid='task-brief'>
      {brief.stale && (
        <Alert severity='warning' sx={{ mb: 1.5 }}>
          The task has been edited since this was written, so it may no longer fit. It is written again the next time the system is quiet.
        </Alert>
      )}

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', mb: 1 }}>
        <Chip size='small' label={risk.label} color={risk.color} />
        <Chip size='small' variant='outlined' label='Automatic · unchecked' />
        <Typography variant='caption' color='text.secondary'>
          Prepared {ageText(brief.preparedAt, Date.now())}
        </Typography>
      </Box>

      <Typography variant='body2' sx={{ fontWeight: 600 }}>
        {brief.summary}
      </Typography>
      {brief.riskReason && (
        <Typography variant='body2' color='text.secondary' sx={{ mt: 0.5 }}>
          Why {brief.risk}: {brief.riskReason}
        </Typography>
      )}

      {brief.steps.length > 0 && (
        <>
          <Heading>What it would involve</Heading>
          <Box component='ol' sx={{ m: 0, pl: 2.5, typography: 'body2' }}>
            {brief.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </Box>
        </>
      )}

      {brief.likelyFiles.length > 0 && (
        <>
          <Heading>Files it is likely to touch</Heading>
          <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
            {brief.likelyFiles.map((file) => (
              <Chip key={file} size='small' label={file} sx={{ fontFamily: 'monospace', height: 22 }} />
            ))}
          </Box>
        </>
      )}

      {brief.openQuestions.length > 0 && (
        <>
          <Heading>To settle before it starts</Heading>
          <Box component='ul' sx={{ m: 0, pl: 2.5, typography: 'body2' }}>
            {brief.openQuestions.map((question, i) => (
              <li key={i}>{question}</li>
            ))}
          </Box>
        </>
      )}

      <Typography variant='caption' color='text.disabled' sx={{ display: 'block', mt: 1.5 }}>
        {BRIEF_DISCLAIMER}
      </Typography>
    </Box>
  );
};
