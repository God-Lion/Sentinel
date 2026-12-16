import React from 'react';
import Box from '@mui/material/Box';
import LinearProgress from '@mui/material/LinearProgress';
import type { SlaReading } from '../data/slaHealth.js';

export type SlaTone = 'success' | 'warning' | 'error';

/** A bar for one observed value, with a tick where the SLA target sits. The words next to it carry the same meaning. */
export const SlaMeter: React.FC<{ reading: SlaReading; tone: SlaTone; label: string; height?: number }> = ({ reading, tone, label, height = 6 }) => (
  <Box sx={{ position: 'relative', py: '3px' }}>
    <LinearProgress variant='determinate' value={reading.fill} color={tone} aria-label={label} sx={{ height, borderRadius: `${height}px` }} />
    <Box
      aria-hidden
      sx={{ position: 'absolute', top: 0, bottom: 0, left: `${reading.marker}%`, width: '2px', ml: '-1px', borderRadius: '1px', bgcolor: 'text.primary' }}
    />
  </Box>
);
