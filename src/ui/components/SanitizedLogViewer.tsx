import React, { useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import TerminalRoundedIcon from '@mui/icons-material/TerminalRounded';
import DeleteSweepRoundedIcon from '@mui/icons-material/DeleteSweepRounded';
import ShieldRoundedIcon from '@mui/icons-material/ShieldRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { formatLogFile, logFileName } from '../../profiles/shared/log_file.js';
import { copyToClipboard, downloadTextFile } from '../utils/clipboard.js';

export const SanitizedLogViewer: React.FC<{ height?: number | string }> = ({ height = 220 }) => {
  const logs = useAgentPipelineStore((state) => state.logs);
  const clearLogs = useAgentPipelineStore((state) => state.clearLogs);
  const [filter, setFilter] = useState<'all' | 'security' | 'error' | 'warn' | 'info'>('all');

  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const filteredLogs = logs.filter((log) => (filter === 'all' ? true : log.level === filter));

  /** What the user sees is what they get: the active filter applies to the exported file too. */
  const buildLogFile = () => formatLogFile(filteredLogs, { filter, totalEntries: logs.length });

  const handleCopy = async () => {
    const ok = await copyToClipboard(buildLogFile());
    setCopyState(ok ? 'copied' : 'failed');
    setTimeout(() => setCopyState('idle'), 2000);
  };

  const handleDownload = () => downloadTextFile(logFileName(), buildLogFile());

  const getLevelColor = (level: string) => {
    switch (level) {
      case 'security':
        return '#A855F7';
      case 'error':
        return '#EF4444';
      case 'warn':
        return '#F59E0B';
      case 'info':
      default:
        return '#38BDF8';
    }
  };

  return (
    <Paper
      elevation={0}
      sx={{
        borderRadius: '16px',
        backgroundColor: '#090D16',
        color: '#E2E8F0',
        border: '1px solid #1E293B',
        overflow: 'hidden',
      }}
    >
      <Box
        sx={{
          p: 2,
          borderBottom: '1px solid #1E293B',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 1.5,
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <TerminalRoundedIcon sx={{ color: '#38BDF8' }} />
          <Typography variant='subtitle1' sx={{ fontWeight: 700, fontFamily: 'monospace', color: '#F8FAFC' }}>
            Real-Time CWE-532 Sanitized Telemetry Console
          </Typography>
          <Chip
            icon={<ShieldRoundedIcon sx={{ color: '#10B981 !important' }} />}
            label='CWE-532 Active'
            size='small'
            sx={{
              backgroundColor: 'rgba(16, 185, 129, 0.15)',
              color: '#34D399',
              fontWeight: 700,
              fontSize: '0.7rem',
            }}
          />
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          {(['all', 'security', 'info', 'warn', 'error'] as const).map((lvl) => (
            <Chip
              key={lvl}
              label={lvl.toUpperCase()}
              size='small'
              clickable
              onClick={() => setFilter(lvl)}
              sx={{
                fontSize: '0.65rem',
                fontWeight: 700,
                backgroundColor: filter === lvl ? '#1E293B' : 'transparent',
                color: filter === lvl ? '#F8FAFC' : '#94A3B8',
                border: '1px solid',
                borderColor: filter === lvl ? '#38BDF8' : '#334155',
              }}
            />
          ))}
          <Button
            size='small'
            disabled={filteredLogs.length === 0}
            startIcon={copyState === 'copied' ? <CheckRoundedIcon /> : <ContentCopyRoundedIcon />}
            onClick={handleCopy}
            aria-label='Copy log to clipboard'
            sx={{
              color: copyState === 'copied' ? '#34D399' : copyState === 'failed' ? '#F87171' : '#94A3B8',
              textTransform: 'none',
              fontSize: '0.75rem',
            }}
          >
            {copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy log'}
          </Button>
          <Button
            size='small'
            disabled={filteredLogs.length === 0}
            startIcon={<DownloadRoundedIcon />}
            onClick={handleDownload}
            aria-label='Download log file'
            sx={{ color: '#94A3B8', textTransform: 'none', fontSize: '0.75rem' }}
          >
            Download .log
          </Button>
          <Button
            size='small'
            startIcon={<DeleteSweepRoundedIcon />}
            onClick={clearLogs}
            sx={{ color: '#94A3B8', textTransform: 'none', fontSize: '0.75rem' }}
          >
            Clear
          </Button>
        </Box>
      </Box>

      <Box
        sx={{
          p: 2,
          height,
          overflowY: 'auto',
          fontFamily: 'monospace',
          fontSize: '0.82rem',
          display: 'flex',
          flexDirection: 'column',
          gap: 0.75,
        }}
      >
        {filteredLogs.length === 0 ? (
          <Typography variant='body2' sx={{ color: '#94A3B8', fontStyle: 'italic', my: 'auto', textAlign: 'center' }}>
            No log events recorded matching the current filter.
          </Typography>
        ) : (
          filteredLogs.map((log) => (
            <Box key={log.id} sx={{ display: 'flex', gap: 1.5, alignItems: 'flex-start' }}>
              <Typography component='span' sx={{ color: '#94A3B8', flexShrink: 0 }}>
                [{log.timestamp}]
              </Typography>
              <Typography
                component='span'
                sx={{
                  color: getLevelColor(log.level),
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  flexShrink: 0,
                  width: 75,
                }}
              >
                {log.level}
              </Typography>
              <Typography component='span' sx={{ color: '#94A3B8', flexShrink: 0 }}>
                [{log.component}]
              </Typography>
              <Typography component='span' sx={{ color: '#E2E8F0', wordBreak: 'break-all' }}>
                {log.message}
              </Typography>
            </Box>
          ))
        )}
      </Box>
    </Paper>
  );
};
